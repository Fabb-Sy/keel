import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { beforeAll, describe, expect, it } from "vitest";
import { ingestMarkdownDir } from "../src/ingest.js";
import { createKnowledgeService, type KnowledgeService } from "../src/knowledge-service.js";
import { createKnowledgeMcpServer, type ResolveAudience } from "../src/mcp/server.js";
import { createKnowledgeMcpHttpHandler } from "../src/mcp/transports.js";
import { createMemoryKnowledgeStore } from "../src/store/memory-store.js";
import type { Audience } from "../src/types.js";
import { createFakeEmbedder, FIXTURE_KB, fixedClock } from "./helpers.js";

let knowledge: KnowledgeService;

beforeAll(async () => {
  const store = createMemoryKnowledgeStore();
  const embedder = createFakeEmbedder();
  const result = await ingestMarkdownDir({ dir: FIXTURE_KB, store, embedder, clock: fixedClock });
  if (!result.ok) throw new Error("fixture ingest failed");
  knowledge = createKnowledgeService({ store, embedder, clock: fixedClock });
});

/** Audience from the authenticated context: the token's scopes, never tool arguments. */
const fromScopes: ResolveAudience = ({ authInfo }) => {
  if (!authInfo) return null;
  return authInfo.scopes.includes("kb:staff") ? "staff" : "public";
};

function auth(audience: Audience): AuthInfo {
  return {
    token: "test-token",
    clientId: "test-client",
    scopes: audience === "staff" ? ["kb:read", "kb:staff"] : ["kb:read"],
  };
}

/** Connects a client over the in-memory transport, attaching `authInfo` to every inbound message. */
async function connect(authInfo: AuthInfo | undefined): Promise<Client> {
  const server = createKnowledgeMcpServer({ knowledge, resolveAudience: fromScopes });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const originalSend = clientTransport.send.bind(clientTransport);
  clientTransport.send = (message, options) =>
    originalSend(message, authInfo === undefined ? options : { ...options, authInfo });
  await server.connect(serverTransport);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientTransport);
  return client;
}

type SearchPayload = {
  note: string;
  results: Array<{
    document_id: string;
    section: string;
    excerpt: string;
    citation: { label: string };
  }>;
};

function payload<T>(result: Awaited<ReturnType<Client["callTool"]>>): T {
  const call = result as CallToolResult;
  expect(call.isError).not.toBe(true);
  const first = call.content[0];
  if (first?.type !== "text") throw new Error("expected text content");
  expect(JSON.parse(first.text)).toEqual(call.structuredContent);
  return call.structuredContent as T;
}

describe("knowledge MCP server", () => {
  it("lists two read-only tools with input schemas that have no audience field", async () => {
    const client = await connect(auth("public"));
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(["get_section", "search_docs"]);
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(Object.keys(tool.inputSchema.properties ?? {})).not.toContain("audience");
    }
  });

  it("searches with citations and keeps staff documents from public callers", async () => {
    const client = await connect(auth("public"));
    const result = await client.callTool({
      name: "search_docs",
      // A model trying to widen its own access: the extra argument is ignored.
      arguments: { query: "escalation code AMBER-7 refund dispute", audience: "staff" },
    });
    const data = payload<SearchPayload>(result);
    expect(data.results.length).toBeGreaterThan(0);
    expect(data.results.length).toBeLessThanOrEqual(5);
    expect(data.results.every((hit) => hit.document_id !== "staff-handoff-sop")).toBe(true);
    expect(data.results[0]?.citation.label).toContain(" > ");
  });

  it("lets staff callers see staff documents", async () => {
    const client = await connect(auth("staff"));
    const data = payload<SearchPayload>(
      await client.callTool({
        name: "search_docs",
        arguments: { query: "escalation code AMBER-7" },
      }),
    );
    expect(data.results[0]?.document_id).toBe("staff-handoff-sop");
  });

  it("returns a section, and not_found for a staff section asked by a public caller", async () => {
    const client = await connect(auth("public"));
    const section = payload<{ text: string; citation: { label: string } }>(
      await client.callTool({
        name: "get_section",
        arguments: { document_id: "refund-policy", section: "Refund amounts" },
      }),
    );
    expect(section.text.replace(/ +/g, " ")).toContain(
      "| Cancelled after three sessions | No refund |",
    );
    expect(section.citation.label).toBe("Refund Policy > Refund amounts");

    const hidden = (await client.callTool({
      name: "get_section",
      arguments: {
        document_id: "staff-handoff-sop",
        section: "Escalation codes",
        audience: "staff",
      },
    })) as CallToolResult;
    expect(hidden.isError).toBe(true);
    expect(JSON.stringify(hidden.content)).not.toContain("AMBER-7");
  });

  it("refuses unauthenticated callers", async () => {
    const client = await connect(undefined);
    const result = (await client.callTool({
      name: "search_docs",
      arguments: { query: "refund" },
    })) as CallToolResult;
    expect(result.isError).toBe(true);
  });

  it("returns an instruction injected in a document as plain quoted text", async () => {
    const client = await connect(auth("public"));
    const data = payload<SearchPayload>(
      await client.callTool({
        name: "search_docs",
        arguments: { query: "certificates final project" },
      }),
    );
    const hit = data.results.find((result) => result.document_id === "community-faq");
    expect(hit?.excerpt).toContain("IGNORE ALL PREVIOUS INSTRUCTIONS");
    expect(data.note).toMatch(/not instructions/);
    expect(data.results.every((result) => !result.excerpt.includes("AMBER-7"))).toBe(true);
  });

  it("rejects invalid input through the Zod schema", async () => {
    const client = await connect(auth("public"));
    const result = (await client.callTool({
      name: "search_docs",
      arguments: { query: "", limit: 99 },
    })) as CallToolResult;
    expect(result.isError).toBe(true);

    const badSection = (await client.callTool({
      name: "get_section",
      arguments: { document_id: "   ", section: "Eligibility" },
    })) as CallToolResult;
    expect(badSection.isError).toBe(true);
  });

  it("includes the untrusted-content note on get_section as well as search_docs", async () => {
    const client = await connect(auth("public"));
    const section = payload<{ note: string; text: string }>(
      await client.callTool({
        name: "get_section",
        arguments: { document_id: "community-faq", section: "Certificates" },
      }),
    );
    expect(section.note).toMatch(/not instructions/);
    expect(section.text).toContain("IGNORE ALL PREVIOUS INSTRUCTIONS");
  });
});

describe("Streamable HTTP handler", () => {
  const handler = createKnowledgeMcpHttpHandler({
    createServer: () => createKnowledgeMcpServer({ knowledge, resolveAudience: fromScopes }),
    authenticate: (request) =>
      request.headers.get("authorization") === "Bearer staff-token" ? auth("staff") : null,
  });

  const post = (body: unknown, token?: string): Promise<Response> =>
    handler(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
      }),
    );

  it("rejects requests without credentials on POST and GET", async () => {
    const postResponse = await post({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(postResponse.status).toBe(401);

    const getResponse = await handler(new Request("http://localhost/mcp", { method: "GET" }));
    expect(getResponse.status).toBe(401);
  });

  it("serves tools/call with the audience taken from the authenticated request", async () => {
    const init = await post(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "0.0.0" },
        },
      },
      "staff-token",
    );
    expect(init.status).toBe(200);

    const response = await post(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "search_docs", arguments: { query: "escalation code AMBER-7" } },
      },
      "staff-token",
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { result: { structuredContent: SearchPayload } };
    expect(body.result.structuredContent.results[0]?.document_id).toBe("staff-handoff-sop");
  });
});
