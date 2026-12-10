import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { fetchRawMessage, fetchThreadMbox, searchLore } from "./lore/client";
import { parseLoreMessage, parseThreadMessage } from "./lore/email";
import { MAX_THREAD_MESSAGES } from "./lore/limits";
import { splitMboxrd, unescapeMboxrd } from "./lore/mbox";
import { validateListName } from "./lore/message-id";
import { LoreError } from "./lore/types";

function toolError(error: unknown) {
  // Upstream reports already start with "lore.kernel.org:"; other errors get the prefix here.
  const raw = error instanceof Error ? error.message : "Unknown lore.kernel.org error";
  const text = raw.startsWith("lore.kernel.org:") ? raw : `lore.kernel.org: ${raw}`;
  return {
    isError: true as const,
    content: [{ type: "text" as const, text }]
  };
}

function toolJson(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }]
  };
}

export function createServer(): McpServer {
  const server = new McpServer({ name: "lore-kernel", version: "0.1.0" });

  server.registerTool(
    "lore_search",
    {
      description: "Search a Public Inbox mailing list on lore.kernel.org and return matching Atom entries.",
      inputSchema: z.object({
        query: z.string().trim().min(1).max(2_048).describe("Public Inbox search query"),
        list: z.string().default("all").describe("Mailing list name, for example all, lkml, dri-devel"),
        limit: z.number().int().min(1).max(20).default(10),
        offset: z.number().int().min(0).max(10_000).default(0)
      })
    },
    async ({ query, list, limit, offset }) => {
      try {
        validateListName(list);
        return toolJson(await searchLore({ query, list, limit, offset }));
      } catch (error) {
        return toolError(error);
      }
    }
  );

  server.registerTool(
    "lore_get_message",
    {
      description: "Fetch and parse one raw RFC 5322 message from lore.kernel.org. Accepts a Message-ID or a lore.kernel.org URL.",
      inputSchema: z.object({
        message_id: z.string().trim().min(1).max(4_096).describe("Message-ID, or https://lore.kernel.org/... message URL")
      })
    },
    async ({ message_id }) => {
      try {
        const { messageId, bytes } = await fetchRawMessage(message_id);
        return toolJson(await parseLoreMessage(bytes, { fallbackMessageId: messageId, includeRaw: true }));
      } catch (error) {
        return toolError(error);
      }
    }
  );

  server.registerTool(
    "lore_get_thread",
    {
      description: "Fetch a thread mbox.gz from lore.kernel.org and return its parsed messages in mbox order.",
      inputSchema: z.object({
        message_id: z.string().trim().min(1).max(4_096).describe("Message-ID, or https://lore.kernel.org/... message URL")
      })
    },
    async ({ message_id }) => {
      try {
        const { messageId, bytes } = await fetchThreadMbox(message_id);
        const allMessages = splitMboxrd(bytes);
        const selected = allMessages.slice(0, MAX_THREAD_MESSAGES);
        const messages = [];
        for (const message of selected) {
          const unescaped = unescapeMboxrd(message);
          try {
            messages.push(await parseThreadMessage(unescaped));
          } catch (error) {
            messages.push({
              message_id: null,
              parse_error: error instanceof Error ? error.message : "Could not parse message"
            });
          }
        }
        return toolJson({
          message_id: messageId,
          count: messages.length,
          truncated: allMessages.length > selected.length,
          messages
        });
      } catch (error) {
        return toolError(error);
      }
    }
  );

  return server;
}
