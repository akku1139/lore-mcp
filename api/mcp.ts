import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "../src/server";

// Vercel entrypoint for the same stateless MCP server that src/index.ts runs on Workers.
// Served at /api/mcp. No auth: the project is intentionally public (see README).
const handler = createMcpHandler(createServer, {
  route: "/api/mcp",
  legacy: "stateless"
});

const noopContext = {
  waitUntil(_promise: Promise<unknown>) {},
  passThroughOnException() {}
};

export default {
  fetch(request: Request): Promise<Response> {
    return handler(request, {}, noopContext as never);
  }
};
