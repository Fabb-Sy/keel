import { describe, expect, it } from "vitest";
import {
  all,
  andThen,
  chatWorkflowId,
  err,
  eventKey,
  isErr,
  isOk,
  isRetryableError,
  map,
  mapErr,
  match,
  ok,
  parsePhoneNumber,
  type Result,
  RetryableError,
  unwrap,
  unwrapOr,
} from "../src/index.js";

type ParseError = { kind: "not_a_number" } | { kind: "negative" };

function parsePositive(input: string): Result<number, ParseError> {
  const value = Number(input);
  if (Number.isNaN(value)) return err({ kind: "not_a_number" });
  if (value < 0) return err({ kind: "negative" });
  return ok(value);
}

describe("Result", () => {
  it("narrows on ok", () => {
    const result = parsePositive("4");
    expect(isOk(result)).toBe(true);
    if (result.ok) expect(result.value).toBe(4);
    expect(ok()).toEqual({ ok: true, value: undefined });
  });

  it("carries typed errors", () => {
    const result = parsePositive("-1");
    expect(isErr(result)).toBe(true);
    if (!result.ok) expect(result.error.kind).toBe("negative");
  });

  it("maps values and errors", () => {
    expect(map(parsePositive("2"), (n) => n * 10)).toEqual(ok(20));
    expect(map(parsePositive("x"), (n) => n * 10)).toEqual(err({ kind: "not_a_number" }));
    expect(mapErr(parsePositive("x"), (e) => e.kind)).toEqual(err("not_a_number"));
    expect(mapErr(parsePositive("3"), (e) => e.kind)).toEqual(ok(3));
  });

  it("chains with andThen and short-circuits on error", () => {
    const half = (n: number): Result<number, "odd"> => (n % 2 === 0 ? ok(n / 2) : err("odd"));
    expect(andThen(parsePositive("8"), half)).toEqual(ok(4));
    expect(andThen(parsePositive("7"), half)).toEqual(err("odd"));
    expect(andThen(parsePositive("-2"), half)).toEqual(err({ kind: "negative" }));
  });

  it("unwraps with a fallback or throws", () => {
    expect(unwrapOr(parsePositive("x"), 0)).toBe(0);
    expect(unwrap(parsePositive("5"))).toBe(5);
    expect(() => unwrap(parsePositive("x"))).toThrow(/not_a_number/);
  });

  it("matches both branches", () => {
    const describe = (r: Result<number, ParseError>) =>
      match(r, { ok: (n) => `ok:${n}`, err: (e) => `err:${e.kind}` });
    expect(describe(parsePositive("1"))).toBe("ok:1");
    expect(describe(parsePositive("-1"))).toBe("err:negative");
  });

  it("collects results with all", () => {
    expect(all([ok(1), ok(2)])).toEqual(ok([1, 2]));
    expect(all([ok(1), err("a"), err("b")])).toEqual(err("a"));
    expect(all([])).toEqual(ok([]));
  });
});

describe("RetryableError", () => {
  it("is detectable and keeps its cause", () => {
    const cause = new Error("ECONNREFUSED");
    const error = new RetryableError("provider unreachable", { cause, retryAfterMs: 500 });
    expect(isRetryableError(error)).toBe(true);
    expect(isRetryableError(new Error("bug"))).toBe(false);
    expect(error.cause).toBe(cause);
    expect(error.retryAfterMs).toBe(500);
    expect(error.name).toBe("RetryableError");
  });
});

describe("ids", () => {
  it("builds per-chat event keys", () => {
    const a = eventKey({ chatId: "1001", messageId: "42" });
    const b = eventKey({ chatId: "1002", messageId: "42" });
    expect(a).toBe("1001:42");
    expect(a).not.toBe(b);
    expect(chatWorkflowId("telegram", a)).toBe("telegram:1001:42");
    expect(() => eventKey({ chatId: "a:b", messageId: "1" })).toThrow();
  });

  it("parses E.164 phone numbers", () => {
    expect(parsePhoneNumber("+62 812-3456-7890")).toBe("+6281234567890");
    expect(parsePhoneNumber("0812345")).toBeUndefined();
  });
});
