import { REQUEST_TIMEOUT_MS, USER_AGENT } from "./limits";
import { LoreError } from "./types";

export interface LoreResponse {
  response: Response;
  cleanup: () => void;
}

export async function fetchLoreResponse(url: URL, accept: string): Promise<LoreResponse> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort("lore request timeout"), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      headers: {
        // Accept: accept,
        Accept: "*/*",
        "User-Agent": USER_AGENT
      },
      signal: controller.signal,
      redirect: "follow"
    });
    return { response, cleanup: () => clearTimeout(timeout) };
  } catch (error) {
    clearTimeout(timeout);
    if (controller.signal.aborted) {
      throw new LoreError("lore.kernel.org request timed out", { cause: error });
    }
    throw new LoreError("Failed to reach lore.kernel.org", { cause: error });
  }
}

export async function readStreamWithLimit(
  stream: ReadableStream<Uint8Array> | null,
  maximumBytes: number,
  label: string
): Promise<Uint8Array> {
  if (!stream) throw new LoreError(`${label}: response body is empty`);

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
        throw new LoreError(`${label}: response exceeded ${maximumBytes} bytes`);
      }
      chunks.push(value);
    }
  } catch (error) {
    try { await reader.cancel(error); } catch { /* best-effort cancellation */ }
    throw error;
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

export async function checkedResponseBytes(
  response: Response,
  maximumBytes: number,
  label: string
): Promise<Uint8Array> {
  if (!response.ok) {
    try { await response.body?.cancel(); } catch { /* best-effort cancellation */ }
    if (response.status === 404) throw new LoreError(`${label}: not found (HTTP 404)`);
    if (response.status === 429) throw new LoreError(`${label}: upstream rate limit (HTTP 429)`);
    throw new LoreError(`${label}: upstream returned HTTP ${response.status}`);
  }

  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maximumBytes) {
    try { await response.body?.cancel(); } catch { /* best-effort cancellation */ }
    throw new LoreError(`${label}: Content-Length exceeds ${maximumBytes} bytes`);
  }
  return readStreamWithLimit(response.body, maximumBytes, label);
}
