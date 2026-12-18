import { describe, expect, it } from "vitest";
import { clientIpFromHeader, ipRateLimitKey } from "../../src/roles/api/client-ip.js";
import { parseApiEnv } from "../../src/roles/api/env.js";
import { parseApprovalPayload } from "../../src/roles/api/intake.js";

describe("client address", () => {
  it("takes the last hop the trusted proxy appended", () => {
    expect(clientIpFromHeader("1.2.3.4, 203.0.113.9")).toBe("203.0.113.9");
    expect(clientIpFromHeader("[2001:db8::1]")).toBe("2001:db8::1");
    expect(clientIpFromHeader("1.2.3.4, not-an-ip")).toBeUndefined();
    expect(clientIpFromHeader(undefined)).toBeUndefined();
  });

  it("keys IPv6 by /64 and mapped IPv4 as IPv4", () => {
    expect(ipRateLimitKey("2001:db8:1:2::10")).toBe("v6:2001:db8:1:2::/64");
    expect(ipRateLimitKey("2001:0db8:0001:0002:ffff:0:0:1")).toBe("v6:2001:db8:1:2::/64");
    expect(ipRateLimitKey("::ffff:198.51.100.7")).toBe("v4:198.51.100.7");
    expect(ipRateLimitKey("0:0:0:0:0:FFFF:c633:6407")).toBe("v4:198.51.100.7");
    expect(ipRateLimitKey("198.51.100.7")).toBe("v4:198.51.100.7");
  });
});

describe("api role settings", () => {
  it("defaults to loopback and the RND 6.8 web chat limits", () => {
    const env = parseApiEnv({});
    expect(env.HOST).toBe("127.0.0.1");
    expect(env.ADMIN_PORT).toBe(3001);
    expect(env.ADMIN_TOKEN).toBeUndefined();
    expect(env.WEBCHAT_MESSAGES_PER_MINUTE).toBe(6);
    expect(env.WEBCHAT_TURNS_PER_SESSION).toBe(20);
    expect(env.WEBCHAT_MAX_ACTIVE_SESSIONS).toBe(20);
    expect(env.WEBCHAT_SESSIONS_PER_IP_PER_DAY).toBe(5);
  });

  it("parses staff ids and refuses weak or reused secrets", () => {
    expect(parseApiEnv({ STAFF_TELEGRAM_USER_IDS: "11, 22,," }).STAFF_TELEGRAM_USER_IDS).toEqual([
      "11",
      "22",
    ]);
    expect(() => parseApiEnv({ STAFF_TELEGRAM_USER_IDS: "abc" })).toThrow(
      /STAFF_TELEGRAM_USER_IDS/,
    );
    expect(() => parseApiEnv({ ADMIN_TOKEN: "short" })).toThrow(/ADMIN_TOKEN/);
    expect(() =>
      parseApiEnv({
        TELEGRAM_WEBHOOK_SECRET: "same-secret",
        TELEGRAM_CALLBACK_SECRET: "same-secret",
      }),
    ).toThrow(/TELEGRAM_CALLBACK_SECRET/);
  });
});

describe("approval payload", () => {
  it("accepts approve and reject with a pending action id only", () => {
    expect(parseApprovalPayload("approve:6f1c2b9e-1d0a-4c55-9a7e-0c2f3d4e5a6b")).toEqual({
      transition: "approve",
      pendingActionId: "6f1c2b9e-1d0a-4c55-9a7e-0c2f3d4e5a6b",
    });
    expect(parseApprovalPayload("reject:pa_1")).toBeUndefined();
    expect(parseApprovalPayload("expire:pa_1")).toBeUndefined();
    expect(parseApprovalPayload("approve:")).toBeUndefined();
    expect(parseApprovalPayload("approve:a:b")).toBeUndefined();
  });
});
