import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";

/**
 * Serves one MCP server over stdin/stdout (local tools, the laptop eval harness). Stdio has no
 * transport auth, so the server's `resolveAudience` decides from its own configuration.
 */
export async function startKnowledgeMcpStdio(server: McpServer): Promise<StdioServerTransport> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  return transport;
}

export interface KnowledgeMcpHttpOptions {
  /** Builds a fresh server per request (stateless mode). */
  createServer: () => McpServer;
  /**
   * Authenticates the HTTP request (bearer token, mTLS header from the proxy, ...). Returns null to
   * reject with 401. The result reaches `resolveAudience` as `authInfo`.
   */
  authenticate: (request: Request) => AuthInfo | null | Promise<AuthInfo | null>;
}

/**
 * Streamable HTTP handler in stateless JSON mode: a Web-standard `(Request) => Response`, so the
 * runtime can mount it in Hono (`app.all("/mcp", (c) => handler(c.req.raw))`).
 */
export function createKnowledgeMcpHttpHandler(
  options: KnowledgeMcpHttpOptions,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const authInfo = await options.authenticate(request);
    if (authInfo === null) {
      return Response.json(
        { jsonrpc: "2.0", error: { code: -32001, message: "unauthorised" }, id: null },
        { status: 401 },
      );
    }
    const server = options.createServer();
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    try {
      await server.connect(transport);
      return await transport.handleRequest(request, { authInfo });
    } finally {
      await server.close();
    }
  };
}
