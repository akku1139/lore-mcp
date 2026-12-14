import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { ATOM_PAGE_MAX, fetchRawMessage, loadThreadPage, loadThreadRecords, parseRawMessage, searchLore } from "./lore/client.ts";
import { groupedSearchResult } from "./lore/group.ts";
import { MAX_MESSAGE_ID_CHARS, validateListName } from "./lore/message-id.ts";
import type { ThreadRecord } from "./lore/records.ts";
import { patchStatusResult, seriesResult, summaryResult } from "./lore/analysis.ts";
import { patchStatusesOf } from "./lore/status.ts";
import { summarizeThread } from "./lore/summary.ts";
import { THREAD_DEFAULTS } from "./lore/thread.ts";
import { MAX_MESSAGE_BODY_CHARS } from "./lore/limits.ts";
import { LoreError } from "./lore/types.ts";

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
  // A long all-alphanumeric id trips the cursor shape too; the length is the real problem there, and
  // the schema below reports it. Only a value that fits is checked for being a cursor.
  if (value.length <= MAX_MESSAGE_ID_CHARS && looksLikeCursor(value)) {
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
        "One entry per Message-ID: lore indexes a mail once per inbox it reached, so a copy posted by a relay (B4 Relay) is merged " +
        "into the author's copy and duplicates_removed says how many copies were merged; an entry with relay=true is a copy that " +
        "only exists as a relay posting (its email is the relay's address, not the author's). A call returns up to limit distinct " +
        "messages: it reads past the page as needed, and next_offset points at the first message the next call should read, so a " +
        "copy that sits next to the one kept is not returned again. " +
        "total is the feed's OpenSearch totalResults: lore's search Atom normally carries none, so it is null in " +
        "practice and count is the number to use. " +
        "Use has_more / next_offset to page. group_by_subject adds `groups`: hits bucketed by normalized subject " +
        "(patch tags and Re: folded). That is approximate by nature - lore's Atom feed has no thread id, so two " +
        "threads with the same subject land in one group and a reply with a changed subject is not joined.",
      inputSchema: z.object({
        query: z.string().trim().max(2_048).optional().describe("Free-form Xapian query, e.g. 'dma-buf' or 's:\"patch\"'"),
        list: z.string().default("all").describe("Mailing list name, for example all, lkml, dri-devel"),
        limit: z.number().int().min(1).max(ATOM_PAGE_MAX).default(10)
          .describe(`Distinct messages to return, 1-${ATOM_PAGE_MAX} (lore's own Atom page size)`),
        offset: z.number().int().min(0).max(10_000).default(0)
          .describe("Hits to skip, 0-10000; pass next_offset from a previous call to page"),
        from: emailSchema.optional().describe("Only messages From this address"),
        to: emailSchema.optional().describe("Only messages To this address"),
        cc: emailSchema.optional().describe("Only messages whose Cc contains this address"),
        subject: z.string().trim().max(300).optional().describe("Subject phrase"),
        after: dateSchema.optional(),
        before: dateSchema.optional(),
        group_by_subject: z.boolean().default(false).describe("Also return hits grouped by normalized subject (approximate)"),
        group_by_thread: z.boolean().default(false).describe("Deprecated alias of group_by_subject; it never grouped by thread")
      })
    },
    async (input) => {
      try {
        validateListName(input.list);
        const result = await searchLore({ ...input, list: input.list });
        if (!input.group_by_subject && !input.group_by_thread) return toolJson(result);
        return toolJson(groupedSearchResult(result));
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
        "Returns headers, decoded body and content metadata. lore serves the message as a one-message mbox, so the " +
        "mbox envelope line is removed and the body's mboxrd \">From\" quoting is reversed; raw is therefore a plain " +
        "RFC 5322 message, clipped at 100000 characters (raw_truncated marks a clip; headers and body are decoded " +
        "independently of it). from is the archived From header; when a relay reposted the mail (B4 Relay and similar) " +
        "that is the relay, and original_from carries the author the X-Original-From header names. " +
        "Use include_raw=false to omit it.",
      inputSchema: z.object({
        message_id: z.string().trim().min(1).max(MAX_MESSAGE_ID_CHARS).describe("Message-ID, or https://lore.kernel.org/... message URL"),
        include_raw: z.boolean().default(true)
      })
    },
    async ({ message_id, include_raw }) => {
      try {
        assertMessageId(message_id);
        const { messageId, bytes } = await fetchRawMessage(message_id);
        return toolJson(await parseRawMessage(messageId, bytes, { includeRaw: include_raw }));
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
        "A message archived once per mailing list it reached is returned once (counts and cursors are per distinct message). " +
        "lore roots a thread at the message you name, and that view can be narrower than the thread itself (a reply whose " +
        "parent was never archived is only reachable from some roots), so the thread is re-read from its cover letter when " +
        "one is visible and the wider view is returned. " +
        "Defaults are low-context: body_mode=\"preview\", quoted replies and diffs omitted. " +
        "body_mode=\"headers\" for structure only and body_mode=\"full\" for long bodies (20000 characters per message and " +
        "60000 for the page unless max_body_chars / max_total_chars raise them; a body that still does not fit is marked " +
        "body_truncated with a body_omitted_reason of per_message_limit or total_budget_exhausted). " +
        "To continue, call again with the same message_id and cursor set to next_cursor. " +
        "page_truncated means messages are missing from this page; body_truncated means a body here is cut short " +
        "(see each message's body_omitted_reason); truncated is the old combined flag.",
      inputSchema: z.object({
        message_id: z.string().trim().min(1).max(MAX_MESSAGE_ID_CHARS).describe("Message-ID, or https://lore.kernel.org/... message URL"),
        cursor: z.string().trim().max(4_096).optional().describe("next_cursor from a previous call (send it here, not as message_id)"),
        offset: z.number().int().min(0).max(100_000).default(0).describe("Index of the first message to return (ignored when cursor is set)"),
        limit: z.number().int().min(1).max(THREAD_DEFAULTS.maxLimit).default(THREAD_DEFAULTS.limit),
        body_mode: z.enum(["headers", "preview", "full"]).default("preview"),
        max_body_chars: z.number().int().min(0).max(MAX_MESSAGE_BODY_CHARS).optional()
          .describe("Per-message body limit, honored up to 100000 (default 1000 in preview mode, 20000 in full)"),
        max_total_chars: z.number().int().min(0).max(500_000).optional()
          .describe("Body budget for the whole page (default 60000); raise it when asking for long bodies"),
        include_quoted: z.boolean().default(false),
        include_diff: z.boolean().default(false).describe("Include diff hunks (a diff is omitted by default)")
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
        message_id: z.string().trim().min(1).max(MAX_MESSAGE_ID_CHARS).describe("Message-ID of a patch or the cover letter, or a lore URL")
      })
    },
    async ({ message_id }) => {
      try {
        const { messageId, records, target } = await loadWithTarget(message_id);
        if (target && !target.subject_info.isPatch) {
          throw new LoreError("the message is not a [PATCH] message; pass a patch or its cover letter", { kind: "invalid_input" });
        }
        return toolJson(seriesResult(records, target ? messageId : null));
      } catch (error) {
        return toolError(error);
      }
    }
  );

  server.registerTool(
    "lore_get_patch_status",
    {
      description:
        "Estimate each patch's state from thread evidence: posted, under_review, changes_requested, queued, applied, possibly_applied, " +
        "rejected, withdrawn, superseded or unknown. Every state lists its evidence with the Message-ID, the sender, and an attribution: " +
        "direct_reply (a reply to this patch), subject_match (a reply with the same title), named_patch (the message names this patch by number in this series, e.g. \"withdraw patch 1/2\"), applied_list (a [NN/TT] line of an applied notice " +
        "linked to this series, matched by number and full title), series_reply (a series-wide reply, such as a NAK to the cover letter, " +
        "which rejects every patch). Series-wide replies appear once in series_evidence and are summarised in series_states. Cover-level automated reviews (an AI summary of the whole series, not a reply to one patch) appear once in series_reviews, kept separate from per-patch reviews and from verdict evidence; their mentioned_patches are the patch numbers the report names as references, not direct reviews of those patches, and they do not change patch or series states. A forwarded message is never evidence. target is the requested patch, or the " +
        "series posting with the same number when the requested message is a later resend (requested_is_later_posting is then true). " +
        "listed_in_applied_notice is true only when a notice names this patch with its full title. Read the evidence, not just the state.",
      inputSchema: z.object({
        message_id: z.string().trim().min(1).max(MAX_MESSAGE_ID_CHARS).describe("Message-ID of a patch or the cover letter, or a lore URL")
      })
    },
    async ({ message_id }) => {
      try {
        const { messageId, records } = await loadWithTarget(message_id);
        return toolJson(patchStatusResult(records, messageId));
      } catch (error) {
        return toolError(error);
      }
    }
  );

  server.registerTool(
    "lore_get_thread_summary",
    {
      description:
        "Summarise a thread without its full text. message_count counts distinct messages (one mail archived by two lists counts once); " +
        "the thread is read from its cover letter, because lore's view of a thread rooted at a reply can miss replies whose parent " +
        "was never archived. " +
        "first_post / last_message are the earliest and latest by Date header; archive_first / archive_last are lore's archive order, " +
        "and timeline lists every message in that same archive order (index is the position in it). " +
        "Participants and the from fields name the author: when a relay reposted the mail, X-Original-From is used instead of the relay. " +
        "timeline gives each message a kind: cover, patch, review, decision (a reply stating applied / queued / rejected / changes requested), " +
        "question (a reply asking something), reply (any other reply), pull_request and announcement (top-level postings of that kind), " +
        "forward (a forwarded message, classified by what it relays), other (any other top-level message). Forwarded messages never " +
        "contribute decisions or questions. decisions lists the decisions with Message-IDs. open_questions gives each question a state: " +
        "open (its patch is not applied), possibly_answered (its patch is applied; evidence_message_id names the notice), or unknown " +
        "(no patch can be matched). A question that a later reply answers directly is not open: it is listed in " +
        "answered_questions with answered_by_message_id, so a message the timeline calls a question is never " +
        "silently absent from the summary. Lists are capped; *_truncated says when.",
      inputSchema: z.object({
        message_id: z.string().trim().min(1).max(MAX_MESSAGE_ID_CHARS).describe("Message-ID of any message in the thread, or a lore URL")
      })
    },
    async ({ message_id }) => {
      try {
        const { messageId, records } = await loadWithTarget(message_id);
        return toolJson(summaryResult(records, messageId));
      } catch (error) {
        return toolError(error);
      }
    }
  );

  return server;
}
