import { describe, expect, it } from "./harness.ts";
import worker from "../src/index.ts";

const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} } as never;
const env = { MCP_AUTH_TOKEN: "" };

function initialize(path: string): Request {
  return new Request(`https://example.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } }
    })
  });
}

describe("entrypoint paths", () => {
  it("serves MCP at /mcp (Workers) and /api/mcp (Vercel)", async () => {
    for (const path of ["/mcp", "/api/mcp"]) {
      const response = await worker.fetch(initialize(path), env, ctx);
      expect(response.status, path).toBe(200);
      expect(await response.text(), path).toContain("lore-kernel");
    }
  });

  it("returns 404 for other paths", async () => {
    const response = await worker.fetch(new Request("https://example.test/"), env, ctx);
    expect(response.status).toBe(404);
  });
});
