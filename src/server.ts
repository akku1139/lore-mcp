import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { fetchRawMessage, loadThread, searchLore } from "./lore/client";
import { parseLoreMessage } from "./lore/email";
import { validateListName } from "./lore/message-id";
import { buildThreadPage, THREAD_DEFAULTS } from "./lore/thread";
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

const dateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD")
  .describe("Date as YYYY-MM-DD (inclusive)");

const emailSchema = z.string().trim().min(3).max(320);

export function createServer(): McpServer {
  const server = new McpServer({ name: "lore-kernel", version: "0.2.0" });

  server.registerTool(
    "lore_search",
    {
      description:
        "Search a Public Inbox mailing list on lore.kernel.org and return matching messages (Atom metadata and a short snippet). " +
        "Structured filters (from, to, cc, subject, after, before) are combined with the free-form Xapian query. " +
        "Use has_more / next_offset to page.",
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
        before: dateSchema.optional()
      })
    },
    async (input) => {
      try {
        validateListName(input.list);
        return toolJson(await searchLore({ ...input, list: input.list }));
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
        "Fetch a thread from lore.kernel.org and return one page of its messages in archive order. " +
        `Defaults are low-context: body_mode="preview", quoted replies and diffs omitted. ` +
        "Use body_mode=\"headers\" for a structure-only pass, body_mode=\"full\" for complete bodies, " +
        "lore_get_message for a single message in full, and next_cursor to read the next page.",
      inputSchema: z.object({
        message_id: z.string().trim().min(1).max(4_096).describe("Message-ID, or https://lore.kernel.org/... message URL"),
        cursor: z.string().max(4_096).optional().describe("next_cursor from a previous call"),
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
        if (looksLikeCursor(input.message_id)) {
          throw new LoreError(
            "message_id looks like a cursor (next_cursor). Pass it as the cursor argument, with the same message_id.",
            { kind: "invalid_input" }
          );
        }
        const { messageId, messages } = await loadThread(input.message_id);
        const page = buildThreadPage(messageId, messages, {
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

  return server;
}
