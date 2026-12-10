import { describe, expect, it } from "vitest";
import entry from "../api/mcp";

describe("Vercel entrypoint", () => {
  it("answers an MCP initialize request", async () => {
    const response = await entry.fetch(
      new Request("https://example.test/api/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "test", version: "0" }
          }
        })
      })
    );
    const text = await response.text();
    expect(response.status).toBe(200);
    expect(text).toContain("lore-kernel");
  });
});
