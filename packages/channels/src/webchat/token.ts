import { createHmac, randomUUID } from "node:crypto";
import { type Clock, err, ok, type Result, systemClock } from "@keel/core";
import { z } from "zod";
import { timingSafeEqualString } from "../http.js";

const DEFAULT_SESSION_TTL_MS = 2 * 60 * 60 * 1000;

const tokenPayloadSchema = z.object({
  sid: z
    .string()
    .min(1)
    .refine((v) => !v.includes(":"), "session id must not contain ':'"),
  iat: z.number().int().nonnegative(),
  exp: z.number().int().positive(),
  iph: z.string().min(1).optional(),
});

export interface WebChatSession {
  sessionId: string;
  token: string;
  issuedAt: Date;
  expiresAt: Date;
}

export interface WebChatTokenClaims {
  sessionId: string;
  issuedAt: Date;
  expiresAt: Date;
  ipHash: string | undefined;
}

export type WebChatTokenError = { kind: "invalid" } | { kind: "expired" } | { kind: "ip_mismatch" };

export interface IssueSessionTokenOptions {
  sessionId?: string;
  clientIp?: string;
  ttlMs?: number;
}

export interface VerifySessionTokenOptions {
  clientIp?: string;
}

function hashClientIp(clientIp: string, secret: string): string {
  return createHmac("sha256", secret)
    .update(`ip:${clientIp}`, "utf8")
    .digest("base64url")
    .slice(0, 22);
}

function signEncodedPayload(encodedPayload: string, secret: string): string {
  return createHmac("sha256", secret).update(encodedPayload, "utf8").digest("base64url");
}

/** Issues an HMAC-SHA256 signed web chat session token with expiry and optional keyed IP hash. */
export function issueWebChatSessionToken(
  deps: {
    sessionSecret: string;
    clock?: Clock;
    generateSessionId?: () => string;
    defaultTtlMs?: number;
  },
  options?: IssueSessionTokenOptions,
): WebChatSession {
  if (deps.sessionSecret.length === 0) {
    throw new Error("sessionSecret must be non-empty");
  }
  const clock = deps.clock ?? systemClock;
  const generateSessionId = deps.generateSessionId ?? randomUUID;
  const sessionId = options?.sessionId ?? generateSessionId();
  if (sessionId.length === 0 || sessionId.includes(":")) {
    throw new Error("Web chat sessionId must be non-empty and contain no ':'");
  }

  const nowMs = clock.now().getTime();
  const ttlMs = options?.ttlMs ?? deps.defaultTtlMs ?? DEFAULT_SESSION_TTL_MS;
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new Error("Session token ttlMs must be a positive number");
  }

  const expiresAtMs = nowMs + ttlMs;
  const payload = {
    sid: sessionId,
    iat: nowMs,
    exp: expiresAtMs,
    ...(options?.clientIp ? { iph: hashClientIp(options.clientIp, deps.sessionSecret) } : {}),
  };

  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signature = signEncodedPayload(encoded, deps.sessionSecret);

  return {
    sessionId,
    token: `${encoded}.${signature}`,
    issuedAt: new Date(nowMs),
    expiresAt: new Date(expiresAtMs),
  };
}

/** Verifies a signed web chat session token (constant-time HMAC, expiry, optional IP binding). */
export function verifyWebChatSessionToken(
  token: string,
  deps: { sessionSecret: string; clock?: Clock },
  options?: VerifySessionTokenOptions,
): Result<WebChatTokenClaims, WebChatTokenError> {
  if (deps.sessionSecret.length === 0) {
    return err({ kind: "invalid" });
  }
  const parts = token.split(".");
  if (parts.length !== 2) {
    return err({ kind: "invalid" });
  }
  const [encoded, providedSig] = parts;
  if (!encoded || !providedSig) {
    return err({ kind: "invalid" });
  }

  const expectedSig = signEncodedPayload(encoded, deps.sessionSecret);
  if (!timingSafeEqualString(providedSig, expectedSig)) {
    return err({ kind: "invalid" });
  }

  let decodedJson: unknown;
  try {
    const raw = Buffer.from(encoded, "base64url").toString("utf8");
    decodedJson = JSON.parse(raw) as unknown;
  } catch {
    return err({ kind: "invalid" });
  }

  const parsed = tokenPayloadSchema.safeParse(decodedJson);
  if (!parsed.success) {
    return err({ kind: "invalid" });
  }

  const clock = deps.clock ?? systemClock;
  const nowMs = clock.now().getTime();
  if (nowMs >= parsed.data.exp) {
    return err({ kind: "expired" });
  }

  if (parsed.data.iph && options?.clientIp) {
    const expectedIpHash = hashClientIp(options.clientIp, deps.sessionSecret);
    if (!timingSafeEqualString(parsed.data.iph, expectedIpHash)) {
      return err({ kind: "ip_mismatch" });
    }
  }

  return ok({
    sessionId: parsed.data.sid,
    issuedAt: new Date(parsed.data.iat),
    expiresAt: new Date(parsed.data.exp),
    ipHash: parsed.data.iph,
  });
}
