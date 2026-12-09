import { createMcpHandler, type StatelessMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

interface Env {
  MCP_AUTH_TOKEN: string;
}

const handler = createMcpHandler(createServer, {
  route: "/mcp",
  legacy: "stateless"
});

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: Parameters<StatelessMcpHandler>[2]
  ): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/mcp") {
      return new Response("Not Found", { status: 404 });
    }

    // CORS preflights do not carry Authorization; the MCP handler validates Origin/Host.
    if (request.method === "OPTIONS") {
      return handler(request, env, ctx);
    }

    /*
    const configuredToken = env.MCP_AUTH_TOKEN;
    if (!configuredToken) {
      return new Response("MCP_AUTH_TOKEN secret is not configured", { status: 503 });
    }
    if (request.headers.get("authorization") !== `Bearer ${configuredToken}`) {
      return new Response("Unauthorized", {
        status: 401,
        headers: { "WWW-Authenticate": "Bearer" }
      });
    }
    */

    return handler(request, env, ctx);
  }
};
