import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { fetchRawMessage, loadThreadPage, loadThreadRecords, searchLore } from "./lore/client";
import { parseLoreMessage } from "./lore/email";
import { groupBySubject } from "./lore/group";
import { validateListName } from "./lore/message-id";
import type { ThreadRecord } from "./lore/records";
import { buildSeries } from "./lore/series";
import { patchStatusesOf } from "./lore/status";
import { summarizeThread } from "./lore/summary";
import { THREAD_DEFAULTS } from "./lore/thread";
import { LoreError } from "./lore/types";

function toolError(error: unknown) {
  // Upstream reports already start with "lore.kernel.org:"; other errors get the prefix here.
  const raw = error instanceof Error ? error.message : "Unknown lore.kernel.org error";
  const prefixed = raw.startsWith("lore.kernel.org:") ? raw : `lore.kernel.org: ${raw}`;
  const kind = error instanceof LoreError ? error.kind : "internal";
  const retryable = error instanceof LoreError ? error.retryable : false;
  const hint = retryable
    ? "This failure may be transient; retrying the same request can succeed."
    : "Do not retry the same request unchanged; change the arguments or the source.";
  return {
    isError: true as const,
    content: [{
      type: "text" as const,
      text: `${prefixed}\n\nerror_kind: ${kind}\nretryable: ${retryable ? "yes" : "no"}\n${hint}`
    }]
  };
}

function toolJson(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }]
  };
}

/** next_cursor is opaque base64url JSON with no "@", which Message-IDs always contain. */
function looksLikeCursor(value: string): boolean {
  return !value.includes("@") && !value.includes("/") && /^[A-Za-z0-9_-]{24,}$/.test(value);
}

function assertMessageId(value: string): void {
  if (looksLikeCursor(value)) {
    throw new LoreError(
      "message_id looks like a cursor (next_cursor). Pass it as the cursor argument, with the same message_id.",
      { kind: "invalid_input" }
    );
  }
}

/** All records of the thread that contains `messageIdInput`, and the record for that message. */
async function loadWithTarget(messageIdInput: string) {
  assertMessageId(messageIdInput);
  const { messageId, records } = await loadThreadRecords(messageIdInput);
  const target: ThreadRecord | null = records.find((r) => r.message_id === messageId) ?? null;
  return { messageId, records, target };
}

/** The cover letter of the series (index 0) with the given version, if the thread has it. */
function coverOf(records: ThreadRecord[], version: number | null): ThreadRecord | null {
  return records.find((r) =>
    r.subject_info.isPatch && r.subject_info.index === 0 && r.subject_info.version === version
  ) ?? null;
}

const dateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD")
  .describe("Date as YYYY-MM-DD (inclusive)");

const emailSchema = z.string().trim().min(3).max(320);

export function createServer(): McpServer {
  const server = new McpServer({ name: "lore-kernel", version: "0.3.0" });

  server.registerTool(
    "lore_search",
    {
      description:
        "Search a Public Inbox mailing list on lore.kernel.org. Returns matching messages (Atom metadata and a short snippet). " +
        "Structured filters (from, to, cc, subject, after, before) are combined with the free-form Xapian query. " +
        "Results are in the order lore returns them (newest first by update time). An empty result is a normal response with count 0. " +
        "Use has_more / next_offset to page. group_by_thread groups hits by normalized subject (approximate).",
      inputSchema: z.object({
        query: z.string().trim().max(2_048).optional().describe("Free-form Xapian query, e.g. 'dma-buf' or 's:\"patch\"'"),
        list: z.string().default("all").describe("Mailing list name, for example all, lkml, dri-devel"),
        limit: z.number().int().min(1).max(20).default(10),
        offset: z.number().int().min(0).max(10_000).default(0),
        from: emailSchema.optional().describe("Only messages From this address"),
        to: emailSchema.optional().describe("Only messages To this address"),
        cc: emailSchema.optional().describe("Only messages whose Cc contains this address"),
        subject: z.string().trim().max(300).optional().describe("Subject phrase"),
        after: dateSchema.optional(),
        before: dateSchema.optional(),
        group_by_thread: z.boolean().default(false).describe("Also return hits grouped by normalized subject (approximate)")
      })
    },
    async (input) => {
      try {
        validateListName(input.list);
        const result = await searchLore({ ...input, list: input.list });
        if (!input.group_by_thread) return toolJson(result);
        return toolJson({
          ...result,
          grouping: "normalized_subject (approximate: lore Atom has no thread id; hits with other subjects are not joined)",
          threads: groupBySubject(result.items)
        });
      } catch (error) {
        return toolError(error);
      }
    }
  );

  server.registerTool(
    "lore_get_message",
    {
      description:
        "Fetch and parse one message from lore.kernel.org. Accepts a Message-ID or a lore.kernel.org URL. " +
        "Returns headers, decoded body and content metadata; use include_raw=false to omit the raw source.",
      inputSchema: z.object({
        message_id: z.string().trim().min(1).max(4_096).describe("Message-ID, or https://lore.kernel.org/... message URL"),
        include_raw: z.boolean().default(true)
      })
    },
    async ({ message_id, include_raw }) => {
      try {
        assertMessageId(message_id);
        const { messageId, bytes } = await fetchRawMessage(message_id);
        return toolJson(await parseLoreMessage(bytes, { fallbackMessageId: messageId, includeRaw: include_raw }));
      } catch (error) {
        return toolError(error);
      }
    }
  );

  server.registerTool(
    "lore_get_thread",
    {
      description:
        "Fetch one page of a thread from lore.kernel.org, in archive order. The mbox is streamed, so large threads work. " +
        "Defaults are low-context: body_mode=\"preview\", quoted replies and diffs omitted. " +
        "body_mode=\"headers\" for structure only, body_mode=\"full\" for complete bodies. " +
        "To continue, call again with the same message_id and cursor set to next_cursor.",
      inputSchema: z.object({
        message_id: z.string().trim().min(1).max(4_096).describe("Message-ID, or https://lore.kernel.org/... message URL"),
        cursor: z.string().max(4_096).optional().describe("next_cursor from a previous call (send it here, not as message_id)"),
        offset: z.number().int().min(0).max(100_000).default(0).describe("Index of the first message to return (ignored when cursor is set)"),
        limit: z.number().int().min(1).max(THREAD_DEFAULTS.maxLimit).default(THREAD_DEFAULTS.limit),
        body_mode: z.enum(["headers", "preview", "full"]).default("preview"),
        max_body_chars: z.number().int().min(0).max(100_000).optional().describe("Per-message body limit"),
        max_total_chars: z.number().int().min(0).max(500_000).optional().describe("Body budget for the whole page"),
        include_quoted: z.boolean().default(false),
        include_diff: z.boolean().default(false)
      })
    },
    async (input) => {
      try {
        assertMessageId(input.message_id);
        const page = await loadThreadPage(input.message_id, {
          bodyMode: input.body_mode,
          maxBodyChars: input.max_body_chars,
          maxTotalChars: input.max_total_chars,
          includeQuoted: input.include_quoted,
          includeDiff: input.include_diff,
          offset: input.offset,
          limit: input.limit,
          cursor: input.cursor
        });
        return toolJson(page);
      } catch (error) {
        return toolError(error);
      }
    }
  );

  server.registerTool(
    "lore_get_patch_series",
    {
      description:
        "Given a patch or cover letter Message-ID, return its whole series: cover letter, patches in order (subject, Message-ID, author, date, " +
        "trailers), missing patch numbers, base-commit, prerequisites, changelog and diffstat from the cover letter, and other versions in the thread. " +
        "Every value comes with the Message-ID it was read from.",
      inputSchema: z.object({
        message_id: z.string().trim().min(1).max(4_096).describe("Message-ID of a patch or the cover letter, or a lore URL")
      })
    },
    async ({ message_id }) => {
      try {
        const { messageId, records, target } = await loadWithTarget(message_id);
        if (target && !target.subject_info.isPatch) {
          throw new LoreError("the message is not a [PATCH] message; pass a patch or its cover letter", { kind: "invalid_input" });
        }
        return toolJson(buildSeries(records, target ? messageId : null));
      } catch (error) {
        return toolError(error);
      }
    }
  );

  server.registerTool(
    "lore_get_patch_status",
    {
      description:
        "Estimate the state of each patch in a series from thread evidence: posted, under_review, changes_requested, queued, applied, " +
        "possibly_applied, rejected, withdrawn, superseded or unknown. Each state lists the messages it came from and how they were " +
        "attributed (direct_reply, subject_match). Replies that name several patches are series-wide: they are listed once each in " +
        "series_evidence and summarised in series_states (applied becomes possibly_applied), and they never change an individual patch's state. " +
        "Read the evidence, not just the state.",
      inputSchema: z.object({
        message_id: z.string().trim().min(1).max(4_096).describe("Message-ID of a patch or the cover letter, or a lore URL")
      })
    },
    async ({ message_id }) => {
      try {
        const { messageId, records, target } = await loadWithTarget(message_id);
        if (!target || !target.subject_info.isPatch) {
          throw new LoreError("the message is not a [PATCH] message in its thread", { kind: "invalid_input" });
        }
        const series = buildSeries(records, messageId);
        const report = patchStatusesOf(records, series, coverOf(records, series.version));
        return toolJson({
          message_id: messageId,
          series: { version: series.version, total: series.total, is_series: series.is_series, notes: series.notes },
          target: report.patches.find((s) => s.message_id === messageId) ?? null,
          patches: report.patches,
          series_states: report.series_states,
          series_evidence: report.series_evidence
        });
      } catch (error) {
        return toolError(error);
      }
    }
  );

  server.registerTool(
    "lore_get_thread_summary",
    {
      description:
        "Summarise a thread without its full text: first and last posts, participants, timeline with a kind for each message " +
        "(cover, patch, review, decision, question, reply), decisions (applied / rejected / changes requested, with Message-IDs), " +
        "and open questions (questions with no later reply from someone else). Lists are capped; *_truncated says when.",
      inputSchema: z.object({
        message_id: z.string().trim().min(1).max(4_096).describe("Message-ID of any message in the thread, or a lore URL")
      })
    },
    async ({ message_id }) => {
      try {
        const { messageId, records, target } = await loadWithTarget(message_id);
        // The series is taken from the message itself if it is a patch, otherwise from the thread's first patch.
        const anchor = target && target.subject_info.isPatch
          ? messageId
          : records.find((r) => r.subject_info.isPatch)?.message_id ?? null;
        const series = anchor ? buildSeries(records, anchor) : buildSeries([], null);
        const statuses = series.is_series ? patchStatusesOf(records, series, coverOf(records, series.version)).patches : [];
        return toolJson(summarizeThread(records, series, messageId, statuses));
      } catch (error) {
        return toolError(error);
      }
    }
  );

  return server;
}
