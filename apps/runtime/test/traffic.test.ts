import { describe, expect, it, vi } from "vitest";
import {
  assertLoopback,
  planTraffic,
  runTraffic,
  TRAFFIC_CORPUS,
  TrafficTargetError,
} from "../src/commands/index.js";

describe("planTraffic", () => {
  it("is deterministic for a seed", () => {
    const options = { seed: "s1", messages: 50, ratePerMinute: 30 };
    expect(planTraffic(options)).toEqual(planTraffic(options));
    expect(planTraffic({ ...options, seed: "s2" })).not.toEqual(planTraffic(options));
  });

  it("rejects unbounded loads and delays that would overflow timers", () => {
    for (const ratePerMinute of [0, Infinity, 601, 0.00001]) {
      expect(() => planTraffic({ messages: 50, ratePerMinute })).toThrow();
    }
    expect(() => planTraffic({ messages: 100001, ratePerMinute: 30 })).toThrow();
    expect(() => planTraffic({ messages: 50, ratePerMinute: 30, concurrency: Infinity })).toThrow();
  });

  it("spaces messages at the requested average rate", () => {
    const plan = planTraffic({ messages: 120, ratePerMinute: 60, jitter: 0 });
    expect(plan).toHaveLength(120);
    expect(plan.at(-1)?.atMs).toBe(119_000);
  });

  it("replays each conversation's turns in order with unique message ids", () => {
    const plan = planTraffic({ messages: 300, ratePerMinute: 120, concurrency: 1, jitter: 0.45 });
    const byVisitor = new Map<number, number[]>();
    for (const message of plan)
      byVisitor.set(message.visitor, [...(byVisitor.get(message.visitor) ?? []), message.turn]);
    for (const turns of byVisitor.values()) expect(turns).toEqual(turns.map((_, i) => i));
    expect(new Set(plan.map((m) => m.messageId)).size).toBe(plan.length);
    for (const message of plan) {
      const conversation = TRAFFIC_CORPUS.find((c) => c.id === message.conversationId);
      expect(conversation?.turns[message.turn]).toBe(message.text);
    }
  });

  it("covers code-switching, opt-out and admin requests in the default mix", () => {
    const categories = new Set(
      planTraffic({ messages: 400, ratePerMinute: 60 }).map((m) => m.category),
    );
    for (const category of [
      "indonesian",
      "english",
      "code_switching",
      "opt_out",
      "admin_request",
    ]) {
      expect(categories.has(category as never)).toBe(true);
    }
  });

  it("honours a mix that selects one category", () => {
    const plan = planTraffic({
      messages: 20,
      ratePerMinute: 60,
      mix: {
        indonesian: 0,
        english: 0,
        code_switching: 0,
        opt_out: 1,
        admin_request: 0,
        handoff: 0,
        noise: 0,
      },
    });
    expect(plan.every((m) => m.category === "opt_out")).toBe(true);
  });
});

describe("runTraffic", () => {
  const plan = planTraffic({ messages: 5, ratePerMinute: 60 });
  it("defaults to dry run and never logs message bodies or tokens", async () => {
    const lines: string[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>();
    const report = await runTraffic({
      plan: plan.map((message) => ({
        ...message,
        text: "private-text",
        conversationId: "private-id",
      })),
      baseUrl: "http://localhost",
      fetch,
      log: (line) => lines.push(line),
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(lines).toHaveLength(5);
    expect(lines.join("")).not.toContain("private");
    expect(report).toMatchObject({ planned: 5, sent: 0 });
  });

  it.each([
    "https://public.example",
    "http://127.0.0.1.evil.example",
    "http://localhost@evil.example",
    "http://secret@localhost",
    "http://localhost.",
    "http://[::1].example",
    "http://[::2]",
    "http://[::ffff:127.0.0.1]",
    "file://localhost",
    "http://127.1",
    "http://2130706433",
    "http://127.0.0.1:65536",
    "http://localhost/?key=secret",
    "http://local%68ost",
    "http://localhost\\@evil.example",
    "http://localhost\n.example",
  ])("rejects unsafe authority %s before opening a session", async (baseUrl) => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    await expect(runTraffic({ plan, baseUrl, dryRun: false, fetch })).rejects.toThrow(
      TrafficTargetError,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it("only accepts literal loopback and pins localhost", () => {
    expect(assertLoopback("http://127.0.0.1:3000").hostname).toBe("127.0.0.1");
    expect(assertLoopback("http://localhost:3000").hostname).toBe("127.0.0.1");
    expect(assertLoopback("http://[::1]:3000").hostname).toBe("[::1]");
    expect(() => assertLoopback("https://secret@localhost")).toThrow(/^expected a loopback HTTP/);
  });

  it("prevents session and message paths from overriding the origin", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    for (const path of ["//evil.example", "https://evil.example", "/\\evil.example"]) {
      const options = { plan, baseUrl: "http://localhost", dryRun: false, fetch };
      await expect(runTraffic({ ...options, sessionPath: path })).rejects.toThrow(
        TrafficTargetError,
      );
      await expect(runTraffic({ ...options, messagesPath: path })).rejects.toThrow(
        TrafficTargetError,
      );
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("paces a delayed backlog and counts failures without logging secrets", async () => {
    let clock = 0;
    const starts: number[] = [];
    const log = vi.fn();
    const report = await runTraffic({
      plan: plan.map((m, turn) => ({ ...m, visitor: 0, atMs: 0, turn })),
      baseUrl: "http://[::1]",
      dryRun: false,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      log,
      fetch: async (url) => {
        if (String(url).endsWith("session")) return Response.json({ token: "private-token" });
        starts.push(clock);
        throw new Error("private-token");
      },
    });
    expect(starts.map((t) => t - (starts[0] ?? 0))).toEqual([0, 100, 200, 300, 400]);
    expect(report.statuses).toEqual({ error: 5 });
    expect(log).not.toHaveBeenCalled();
    expect(JSON.stringify(report)).not.toContain("private");
  });

  it("opens one session per visitor and posts each turn with its token", async () => {
    const plan = planTraffic({ messages: 12, ratePerMinute: 600, concurrency: 3 });
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    let clock = 0;
    let tokens = 0;
    const fakeFetch = (async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      calls.push({ url: String(url), ...(init ? { init } : {}) });
      if (String(url).endsWith("/webchat/session")) {
        tokens += 1;
        return Response.json({ token: `tok-${tokens}` });
      }
      return new Response(null, { status: calls.length % 5 === 0 ? 429 : 202 });
    }) as typeof fetch;
    const report = await runTraffic({
      plan,
      baseUrl: "http://localhost:3000",
      dryRun: false,
      fetch: fakeFetch,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    const visitors = new Set(plan.map((m) => m.visitor)).size;
    for (const call of calls) {
      expect(new URL(call.url).hostname).toBe("127.0.0.1");
      expect(call.init?.redirect).toBe("error");
    }
    expect(report.sessions).toBe(visitors);
    expect(report.sent).toBe(12);
    expect(calls.filter((c) => c.url.endsWith("/webchat/session"))).toHaveLength(visitors);
    const posts = calls.filter((c) => c.url.endsWith("/webchat/messages"));
    expect(posts).toHaveLength(12);
    for (const post of posts) {
      expect(new Headers(post.init?.headers).get("authorization")).toMatch(/^Bearer tok-\d+$/);
      const body = JSON.parse(String(post.init?.body)) as { messageId: string; text: string };
      expect(plan.some((m) => m.messageId === body.messageId && m.text === body.text)).toBe(true);
    }
    expect((report.statuses["202"] ?? 0) + (report.statuses["429"] ?? 0)).toBe(12);
  });
});
