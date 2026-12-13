import { REQUEST_TIMEOUT_MS, USER_AGENT } from "./limits.ts";
import { LoreError, type LoreErrorKind } from "./types.ts";

/** How much of an upstream response body is included in an error report. */
export const ERROR_BODY_PREVIEW_BYTES = 4_096;

/**
 * Content-Length as a number, or null when the upstream did not declare one. `Number(null)` is 0,
 * so reading the header directly made "no length declared" look like "an empty body", which turned
 * the short-body check into dead code and let a Content-Length pre-check pass for a huge body.
 */
export function contentLengthOf(headers: Headers): number | null {
  const raw = headers.get("content-length");
  if (raw === null) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}
const MAX_REPORTED_HEADERS = 40;
const MAX_HEADER_VALUE_CHARS = 300;

export interface LoreResponse {
  response: Response;
  cleanup: () => void;
  /** Milliseconds from request start until response headers arrived. */
  elapsedMs: number;
  /** Aborted by our own REQUEST_TIMEOUT_MS budget, which also covers reading the body. */
  signal: AbortSignal;
}

export async function fetchLoreResponse(url: URL, accept: string): Promise<LoreResponse> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort("lore request timeout"), REQUEST_TIMEOUT_MS);
  const started = Date.now();

  try {
    const response = await fetch(url, {
      headers: {
        Accept: accept,
        "User-Agent": USER_AGENT
      },
      signal: controller.signal,
      redirect: "follow"
    });
    return {
      response,
      cleanup: () => clearTimeout(timeout),
      elapsedMs: Date.now() - started,
      signal: controller.signal
    };
  } catch (error) {
    clearTimeout(timeout);
    const elapsedMs = Date.now() - started;
    const cause = error instanceof Error ? error.message : String(error);
    const timedOut = controller.signal.aborted;
    throw new LoreError(
      formatUpstreamReport({
        kind: timedOut ? "timeout" : "network",
        label: timedOut ? "lore request timed out" : "lore request failed before a response was received",
        requestUrl: url.toString(),
        elapsedMs,
        networkError: cause,
        hint: timedOut
          ? `No response within ${REQUEST_TIMEOUT_MS} ms. lore.kernel.org may be slow or unreachable from this worker.`
          : "The connection failed before any HTTP status was received (DNS, TLS, reset, or network error)."
      }),
      { cause: error, kind: timedOut ? "timeout" : "network" }
    );
  }
}

/**
 * The request budget covers the whole exchange, not just the headers: aborts and broken streams
 * during a body read used to escape as internal errors, which told the LLM not to retry a request
 * that timed out and would very likely succeed on a second try.
 */
export function classifyReadError(
  error: unknown,
  context: { label: string; requestUrl: string; elapsedMs?: number | undefined; signal?: AbortSignal | undefined }
): LoreError {
  if (error instanceof LoreError) return error;
  const cause = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  const timedOut = context.signal?.aborted ?? false;
  const kind: LoreErrorKind = timedOut ? "timeout" : "network";
  return new LoreError(
    formatUpstreamReport({
      kind,
      label: timedOut
        ? `${context.label} timed out while the response body was being read`
        : `${context.label} failed while the response body was being read`,
      requestUrl: context.requestUrl,
      elapsedMs: context.elapsedMs,
      networkError: cause,
      hint: timedOut
        ? `Response headers arrived, but the body did not finish within the ${REQUEST_TIMEOUT_MS} ms request budget. ` +
          "The same request may succeed on a retry, or with a smaller page (limit / offset)."
        : "The connection broke after response headers arrived (reset or truncated body). This is usually transient."
    }),
    { cause: error, kind }
  );
}

export interface ReadContext {
  requestUrl: string;
  elapsedMs?: number | undefined;
  signal?: AbortSignal | undefined;
}

export interface PreviewContext {
  label: string;
  requestUrl: string;
  elapsedMs?: number | undefined;
  signal?: AbortSignal | undefined;
}

/**
 * Read at most `maxBytes` of a body and cancel the rest. This is used to describe a response that is
 * already a failure, so it does not throw: whatever was read is returned together with the failure,
 * and the caller decides whether the preview is still worth reporting. Silently dropping the failure
 * made a stalled body look like a short one.
 */
export async function readPreview(
  response: Response,
  maxBytes: number,
  context?: PreviewContext
): Promise<{ bytes: Uint8Array; truncated: boolean; error?: LoreError }> {
  const stream = response.body;
  if (!stream) return { bytes: new Uint8Array(0), truncated: false };

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  let readError: LoreError | undefined;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      // Read first, then decide: a body that ends exactly on the budget is not truncated, and the
      // old order (check the budget before reading) reported one that did.
      const remaining = maxBytes - total;
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        truncated = true;
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch (error) {
    readError = classifyReadError(error, context ?? {
      label: "lore response",
      requestUrl: response.url
    });
  } finally {
    try { await reader.cancel(); } catch { /* best-effort cancellation */ }
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return readError ? { bytes, truncated, error: readError } : { bytes, truncated };
}

export async function readStreamWithLimit(
  stream: ReadableStream<Uint8Array> | null,
  maximumBytes: number,
  label: string,
  context?: ReadContext
): Promise<Uint8Array> {
  if (!stream) throw new LoreError(`${label}: response body is empty`, { kind: "upstream_unavailable" });

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maximumBytes) {
        await reader.cancel("response size limit exceeded");
        throw new LoreError(`${label}: response exceeded ${maximumBytes} bytes`, { kind: "response_too_large" });
      }
      chunks.push(value);
    }
  } catch (error) {
    try { await reader.cancel(error); } catch { /* best-effort cancellation */ }
    throw context ? classifyReadError(error, { label, requestUrl: context.requestUrl, elapsedMs: context.elapsedMs, signal: context.signal }) : error;
  } finally {
    reader.releaseLock();
  }

  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

/** Hints for the LLM on what a failure means and whether retrying is useful. */
export function hintForStatus(status: number, headers: Headers, bodyLooksLikeHtml: boolean): string {
  if (status === 404) {
    return "Not found on lore. Check the Message-ID spelling (angle brackets are optional) and the list name.";
  }
  if (status === 403) {
    return "Forbidden by the upstream. A bot or WAF rule likely matched this client. Retrying the same request will probably fail again.";
  }
  if (status === 429) {
    const retryAfter = headers.get("retry-after");
    return retryAfter
      ? `Rate limited. Wait at least ${retryAfter} seconds before retrying.`
      : "Rate limited. Back off before retrying.";
  }
  if (status >= 520 && status <= 530) {
    const ray = headers.get("cf-ray");
    return (
      "Cloudflare's edge could not get a valid response from the lore origin" +
      (ray ? ` (cf-ray: ${ray})` : "") +
      ". This is an upstream/network failure; the request itself is well-formed, and it may be transient."
    );
  }
  if (status >= 500) {
    return "lore server error. This may be transient.";
  }
  if (bodyLooksLikeHtml) {
    return htmlHint;
  }
  return "Unexpected HTTP status for this endpoint.";
}

const htmlHint =
  "Received an HTML page instead of the requested data. This is typically Anubis bot-protection " +
  "(a proof-of-work challenge page). This client cannot pass it, so the data is not available " +
  "through this request path right now. Do not retry in a tight loop.";

function looksLikeHtml(response: Response, body: Uint8Array): boolean {
  const type = response.headers.get("content-type") ?? "";
  if (/^\s*text\/html\b/i.test(type)) return true;
  const head = new TextDecoder("utf-8", { fatal: false }).decode(body.subarray(0, 512)).trimStart().toLowerCase();
  return head.startsWith("<!doctype html") || head.startsWith("<html");
}

function formatHeaders(headers: Headers): string {
  const lines: string[] = [];
  headers.forEach((value, name) => {
    if (lines.length >= MAX_REPORTED_HEADERS) return;
    if (name === "set-cookie") {
      lines.push(`  ${name}: <redacted, ${value.length} chars>`);
      return;
    }
    const shown = value.length > MAX_HEADER_VALUE_CHARS
      ? `${value.slice(0, MAX_HEADER_VALUE_CHARS)}...`
      : value;
    lines.push(`  ${name}: ${shown}`);
  });
  return lines.length > 0 ? lines.join("\n") : "  (none)";
}

/** Map an upstream HTTP status to an error kind the LLM can act on. */
export function kindForStatus(status: number, bodyLooksLikeHtml: boolean): LoreErrorKind {
  if (status === 404) return "not_found";
  if (status === 429) return "rate_limited";
  if (status === 403) return "upstream_blocked";
  if (status >= 500) return "upstream_unavailable";
  return bodyLooksLikeHtml ? "upstream_blocked" : "upstream_unavailable";
}

export interface UpstreamReport {
  kind?: LoreErrorKind | undefined;
  label: string;
  requestUrl: string;
  finalUrl?: string | undefined;
  status?: number | undefined;
  statusText?: string | undefined;
  headers?: Headers | undefined;
  elapsedMs?: number | undefined;
  body?: { bytes: Uint8Array; truncated: boolean; error?: LoreError } | undefined;
  /** Set when the body was not read at all (see readPreview). */
  bodyError?: string | undefined;
  networkError?: string | undefined;
  hint?: string | undefined;
}

/** Render an upstream failure as plain text that an LLM can read and act on. */
export function formatUpstreamReport(report: UpstreamReport): string {
  const lines: string[] = [];
  lines.push(`lore.kernel.org: ${report.label}`);
  lines.push(`Request URL: ${report.requestUrl}`);
  if (report.finalUrl && report.finalUrl !== report.requestUrl) {
    lines.push(`Final URL (after redirects): ${report.finalUrl}`);
  }
  if (report.status !== undefined) {
    lines.push(`Status: ${report.status}${report.statusText ? ` ${report.statusText}` : ""}`);
  }
  if (report.elapsedMs !== undefined) {
    lines.push(`Elapsed: ${report.elapsedMs} ms`);
  }
  if (report.networkError) {
    lines.push(`Network error: ${report.networkError}`);
  }
  if (report.headers) {
    lines.push("Response headers:");
    lines.push(formatHeaders(report.headers));
  }
  if (report.body) {
    const text = new TextDecoder("utf-8", { fatal: false }).decode(report.body.bytes);
    // The cap is whatever the caller read with, not the constant this module happens to use: a
    // preview read with a larger budget (the search page reads 16 KiB) must not claim 4 KiB.
    const note = report.body.truncated ? `, truncated to ${report.body.bytes.byteLength} bytes` : "";
    lines.push(`Response body (${report.body.bytes.byteLength} bytes read${note}):`);
    lines.push("<<<");
    lines.push(text);
    lines.push(">>>");
    if (report.body.error) {
      // The status is still the primary failure; say that the body could not be read in full.
      lines.push(`Reading the body failed after ${report.body.bytes.byteLength} bytes: ${report.body.error.kind}`);
    }
  } else if (report.bodyError) {
    lines.push(`Response body could not be read: ${report.bodyError}`);
  }
  if (report.hint) {
    lines.push(`Hint: ${report.hint}`);
  }
  return lines.join("\n");
}

/**
 * Throw a detailed LoreError unless the response is a usable 2xx non-HTML response.
 * Used for every upstream call, so the LLM always gets status, headers and body on failure.
 */
export interface ResponseContext {
  elapsedMs?: number | undefined;
  /** The request's abort signal, so a body read while reporting is classified as a timeout. */
  signal?: AbortSignal | undefined;
  /**
   * A body the caller already read (an empty-result page, say). Reusing it means the bytes are read
   * once and any read failure is reported, instead of rebuilding a Response to read them again.
   */
  preview?: { bytes: Uint8Array; truncated: boolean; error?: LoreError } | undefined;
}

/** Hint for a failure whose status arrived but whose body did not. */
const BODY_READ_FAILED_HINT =
  "The status line arrived, but the body did not: this is a transport failure, so the same request may work on a retry.";

/**
 * The kind of failure that reading the body produced, when it is a transport failure. A timeout or a
 * broken connection is a failure of the *read*, not of the HTTP status: reporting a timed-out body as
 * "upstream_blocked, do not retry" tells the caller to give up on a request that never completed.
 */
function bodyReadFailureKind(body: { error?: LoreError | undefined }): LoreErrorKind | null {
  const kind = body.error?.kind;
  return kind === "timeout" || kind === "network" ? kind : null;
}

export async function assertUsableResponse(
  response: Response,
  label: string,
  requestUrl: string,
  context: ResponseContext = {}
): Promise<void> {
  const finalUrl = response.url || requestUrl;
  const redirected = finalUrl !== requestUrl ? finalUrl : undefined;
  const elapsedMs = context.elapsedMs;
  const readBody = async () => context.preview ?? readPreview(response, ERROR_BODY_PREVIEW_BYTES, {
    label, requestUrl, elapsedMs, signal: context.signal
  });

  if (!response.ok) {
    const body = await readBody();
    const bodyIsHtml = looksLikeHtml(response, body.bytes);
    // The status speaks for itself (404 not_found, 429 rate_limited, 5xx upstream_unavailable): a
    // body that failed to arrive is detail on top of it, not a different failure.
    const kind = kindForStatus(response.status, bodyIsHtml);
    throw new LoreError(
      formatUpstreamReport({
        kind,
        label: `${label} failed with HTTP ${response.status}`,
        requestUrl,
        finalUrl: redirected,
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
        elapsedMs,
        body,
        hint: hintForStatus(response.status, response.headers, bodyIsHtml)
      }),
      { kind }
    );
  }

  // A 2xx HTML page where data was expected: usually an Anubis challenge.
  const contentType = response.headers.get("content-type") ?? "";
  if (/^\s*text\/html\b/i.test(contentType)) {
    const body = await readBody();
    const readKind = bodyReadFailureKind(body);
    if (readKind !== null) {
      // "upstream_blocked" is derived from the *body* looking like a challenge. When the body did not
      // arrive, that claim cannot be made: the failure is the read, and it is retryable.
      throw new LoreError(
        formatUpstreamReport({
          kind: readKind,
          label: `${label} returned an HTML page (HTTP ${response.status}) whose body could not be read`,
          requestUrl,
          finalUrl: redirected,
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
          elapsedMs,
          body,
          hint: BODY_READ_FAILED_HINT
        }),
        { kind: readKind }
      );
    }
    throw new LoreError(
      formatUpstreamReport({
        kind: "upstream_blocked",
        label: `${label} returned an HTML page instead of data (HTTP ${response.status})`,
        requestUrl,
        finalUrl: redirected,
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
        elapsedMs,
        body,
        hint: htmlHint
      }),
      { kind: "upstream_blocked" }
    );
  }
}

export async function checkedResponseBytes(
  response: Response,
  maximumBytes: number,
  label: string,
  requestUrl: string,
  elapsedMs?: number,
  signal?: AbortSignal
): Promise<Uint8Array> {
  await assertUsableResponse(response, label, requestUrl, { elapsedMs, signal });

  const contentLength = contentLengthOf(response.headers);
  if (contentLength !== null && contentLength > maximumBytes) {
    try { await response.body?.cancel(); } catch { /* best-effort cancellation */ }
    throw new LoreError(`${label}: Content-Length exceeds ${maximumBytes} bytes`, { kind: "response_too_large" });
  }
  return readStreamWithLimit(response.body, maximumBytes, label, { requestUrl, elapsedMs, signal });
}

export interface GuardHooks {
  /** How to turn a read failure into a LoreError. Defaults to classifyReadError(). */
  classify?: (error: unknown) => LoreError;
  /** Called once when the wrapped stream ends cleanly (its transport delivered everything). */
  onEnd?: () => void;
}

/**
 * Re-throw failures of a stream the caller reads later (a decompressed mbox) as classified
 * LoreErrors, so a timeout or a truncated body does not surface as an internal error.
 */
export function guardedStream(
  stream: ReadableStream<Uint8Array>,
  label: string,
  context: ReadContext,
  hooks: GuardHooks = {}
): ReadableStream<Uint8Array> {
  const reader = stream.getReader();
  const classify = hooks.classify
    ?? ((error: unknown) => classifyReadError(error, { label, requestUrl: context.requestUrl, elapsedMs: context.elapsedMs, signal: context.signal }));
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          hooks.onEnd?.();
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (error) {
        controller.error(classify(error));
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    }
  });
}

export interface DecompressionContext extends ReadContext {
  /** The compressed stream delivered its last byte: the body that arrived is complete. */
  transportComplete: boolean;
  bytesRead: number;
  /** Content-Length, when the upstream declared one. */
  expectedBytes: number | null;
}

/**
 * A gzip body that cannot be decoded is not the same failure as a connection that broke: if the
 * whole response arrived, retrying the same request will produce the same bytes. Only a transfer
 * that stopped early (or an aborted request) is worth retrying.
 */
export function classifyDecompressionError(error: unknown, label: string, context: DecompressionContext): LoreError {
  if (error instanceof LoreError) return error;
  const truncated = context.expectedBytes !== null && context.bytesRead < context.expectedBytes;
  if (context.signal?.aborted || !context.transportComplete || truncated) {
    return classifyReadError(error, {
      label,
      requestUrl: context.requestUrl,
      elapsedMs: context.elapsedMs,
      signal: context.signal
    });
  }
  const cause = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return new LoreError(
    formatUpstreamReport({
      kind: "parse_failed",
      label: `${label} returned a gzip stream that could not be decoded`,
      requestUrl: context.requestUrl,
      elapsedMs: context.elapsedMs,
      networkError: cause,
      hint:
        `The whole response arrived (${context.bytesRead} bytes) but it is not a complete gzip stream. ` +
        "Retrying is unlikely to help; fetch the thread a page at a time, or read single messages by Message-ID."
    }),
    { cause: error, kind: "parse_failed" }
  );
}
