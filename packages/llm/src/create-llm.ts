import {
  type ChannelKind,
  type Clock,
  err,
  type LlmCallMeta,
  type LlmError,
  type LlmMessage,
  type LlmPort,
  type LlmUsage,
  ok,
  type Result,
  RetryableError,
  systemClock,
} from "@keel/core";
import {
  generateText,
  InvalidResponseDataError,
  jsonSchema,
  type ModelMessage,
  NoObjectGeneratedError,
  Output,
} from "ai";
import { z } from "zod";
import { type BudgetStore, createInMemoryBudgetStore } from "./budget.js";
import { type CircuitBreaker, createCircuitBreaker } from "./circuit-breaker.js";
import { type LlmConfig, type LlmConfigInput, parseLlmConfig } from "./config.js";
import { costMicros } from "./cost.js";
import { withinDeadline } from "./deadline.js";
import { type Embedder, embeddingOrigin, InvalidEmbeddingError } from "./embedder.js";
import { classifyError, failedBeforeRequest, type TransientReason } from "./errors.js";
import { parseModelSpec } from "./model-spec.js";
import { checkResolver, createModelResolver, type ModelResolver } from "./providers.js";
import { telemetryOptions } from "./telemetry.js";
import { assertTrainingPolicy } from "./training-guard.js";

/** At most two model attempts per call, counting the fallback and the schema repair. */
export const MAX_MODEL_ATTEMPTS = 2;

/** Pause before retrying the same model after a transient failure when no fallback is left. */
export const SAME_ROUTE_RETRY_MS = 500;

/** Waits `ms`, ending early on abort; the caller's deadline then surfaces as its own error. */
async function pause(ms: number, signal: AbortSignal): Promise<void> {
  await new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
  signal.throwIfAborted();
}

export type LlmAttemptOutcome =
  "ok" | "invalid_output" | "refused" | "context_too_long" | "transient" | "circuit_open" | "fatal";

/**
 * One record per model attempt, for the cost ledger, metrics and the served-model check.
 * Contains no message content.
 */
export interface LlmCallRecord {
  operation: "generateObject" | "embed";
  agent: string;
  promptVersion: string;
  traceId: string | undefined;
  route: "primary" | "fallback" | "embedding";
  requestedModel: string;
  /** Model ID reported by the provider, when it reported one. */
  servedModel: string | undefined;
  /** The provider served a different model than requested (silent reroute of a retired model). */
  modelMismatch: boolean;
  attempt: number;
  outcome: LlmAttemptOutcome;
  transientReason: TransientReason | undefined;
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
  latencyMs: number;
  /** The agent's daily budget passed its soft limit with this reservation. */
  softLimitReached: boolean;
}

export interface LlmDeps {
  config: LlmConfigInput;
  clock?: Clock;
  /** Defaults to an in-memory store built from `config.budgets`. */
  budget?: BudgetStore;
  /** Defaults to a breaker built from `config.breaker` and `clock`. */
  breaker?: CircuitBreaker;
  /** Defaults to real provider clients. Tests pass `ai/test` mock models. */
  models?: ModelResolver;
  /** Required for `embed`; see `createEmbedder` and `createFakeEmbedder`. */
  embedder?: Embedder;
  onModelMismatch?: (record: LlmCallRecord) => void;
  onCall?: (record: LlmCallRecord) => void;
}

export interface Llm extends LlmPort {
  /** Bind at ingress because LlmCallMeta carries the agent but no channel. */
  forChannel(channel: ChannelKind): LlmPort;
  readonly config: LlmConfig;
  readonly budget: BudgetStore;
  readonly breaker: CircuitBreaker;
}

const REPAIR_TEXT_LIMIT = 4000;

function toModelMessage(message: LlmMessage): ModelMessage {
  if (message.role === "system") return { role: "system", content: message.content };
  if (message.role === "assistant") return { role: "assistant", content: message.content };
  if (message.role === "user") return { role: "user", content: message.content };
  // The port carries tool output as plain text without a tool call ID, so it is passed as context.
  return { role: "user", content: `Tool result:\n${message.content}` };
}

function toModelMessages(messages: readonly LlmMessage[]): ModelMessage[] {
  return messages.map(toModelMessage);
}

type Answer<T> =
  | { kind: "ok"; value: T }
  | { kind: "invalid_output"; text?: string }
  | { kind: "refused" }
  | { kind: "context_too_long" }
  | { kind: "budget_exhausted" };
type Attempt<T> = Answer<T> | { kind: "transient"; reason: TransientReason; skipped?: boolean };
type Reply<T> = {
  answer: Answer<T>;
  servedModel?: string;
  inputTokens: number;
  outputTokens: number;
};

const responseVersion = z.object({ modelVersion: z.string().min(1) });
function servedModel(response?: { body?: unknown; modelId?: string }) {
  // The SDK can fill modelId with the requested ID even when the raw response disagrees.
  return responseVersion.safeParse(response?.body).data?.modelVersion ?? response?.modelId;
}

function businessError(answer: Exclude<Answer<unknown>, { kind: "ok" }>): LlmError {
  switch (answer.kind) {
    case "refused":
      return { kind: "refused", detail: "the provider filtered the response" };
    case "invalid_output":
      return { kind: "invalid_output", detail: "model response failed validation" };
    default:
      return answer;
  }
}

function sliceFor(agent: string, channel?: ChannelKind) {
  if (channel === "web" || ["web", "webchat", "web-chat"].includes(agent)) return "web";
  if (channel) return "messaging";
  if (["sales", "retention"].includes(agent)) return "background";
  if (["staff", "self-check", "reserve", "knowledge", "ingest"].includes(agent)) return "reserve";
  return "messaging";
}

const zeroUsage = (): LlmUsage => ({ inputTokens: 0, outputTokens: 0, costMicros: 0 });

export function createLlm(deps: LlmDeps): Llm {
  const config = parseLlmConfig(deps.config);
  const clock = deps.clock ?? systemClock;
  const now = () => clock.now().getTime();
  const routes = [config.routes.primary];
  if (config.routes.fallback) routes.push(config.routes.fallback);
  const embedder = deps.embedder;
  const embeddingSpec = embedder?.model;
  const specs = [...routes];
  if (embedder) {
    const origin = embeddingOrigin(embedder);
    if (origin !== "offline") {
      specs.push(embedder.model);
      if (origin) {
        const { provider } = parseModelSpec(embedder.model);
        assertTrainingPolicy({
          providers: { [provider]: origin },
          privacy: config.privacy,
          specs: [embedder.model],
        });
      }
    }
  }
  assertTrainingPolicy({ providers: config.providers, privacy: config.privacy, specs });

  const models = deps.models ?? createModelResolver(config.providers, config.privacy);
  checkResolver(models, config.providers, routes);
  const budget =
    deps.budget ??
    createInMemoryBudgetStore({
      clock,
      policy: config.budgets,
    });
  const breaker = deps.breaker ?? createCircuitBreaker({ clock, ...config.breaker });
  const unqualified = new Map<string, string>();

  function retry(reason: TransientReason, specs: string[]) {
    const delays = specs.map((spec) => breaker.retryAfterMs(parseModelSpec(spec).provider) ?? 0);
    return new RetryableError(`llm call failed (${reason})`, {
      retryAfterMs: Math.max(...delays) || undefined,
    });
  }

  // All model operations settle their own reservation exactly once. Store and observer
  // exceptions stay outside the provider catch so they cannot initiate a repair or failover.
  async function attempt<T>(args: {
    meta: LlmCallMeta;
    channel?: ChannelKind;
    spec: string;
    route: LlmCallRecord["route"];
    number: number;
    tokens: number;
    signal: AbortSignal;
    usage: LlmUsage;
    invoke: (signal: AbortSignal) => Promise<Reply<T>>;
  }): Promise<Attempt<T>> {
    const { meta, channel, spec, route, number, signal, usage } = args;
    signal.throwIfAborted();
    const { provider, modelId } = parseModelSpec(spec);
    if (unqualified.has(spec)) return { kind: "invalid_output" };
    const slice = sliceFor(meta.agent, channel);
    const agent = config.budgets.slicePercent ? slice : meta.agent;
    // Injected stores may predate the atomic lowPriority check.
    if (deps.budget && slice === "background" && (await budget.status(agent)).softLimitReached)
      return { kind: "budget_exhausted" };
    signal.throwIfAborted();
    const reserved = await budget.reserve({
      agent,
      requests: 1,
      tokens: args.tokens,
      lowPriority: slice === "background",
    });
    if (!reserved.ok) return { kind: "budget_exhausted" };
    const { reservation, softLimitReached } = reserved.value;
    const release = () => budget.reconcile(reservation, { requests: 0, tokens: 0, costMicros: 0 });
    if (signal.aborted || unqualified.has(spec)) {
      await release();
      signal.throwIfAborted();
      return { kind: "invalid_output" };
    }
    const base = {
      operation: route === "embedding" ? ("embed" as const) : ("generateObject" as const),
      agent: meta.agent,
      promptVersion: meta.promptVersion,
      traceId: meta.traceId,
      route,
      requestedModel: spec,
      softLimitReached,
    };
    const permit = breaker.acquire(provider);
    if (!permit) {
      await release();
      const reason = breaker.retryAfterMs(provider) === undefined ? "circuit_open" : "rate_limited";
      deps.onCall?.({
        ...base,
        ...zeroUsage(),
        servedModel: undefined,
        modelMismatch: false,
        attempt: number - 1,
        outcome: "circuit_open",
        transientReason: reason,
        latencyMs: 0,
      });
      return { kind: "transient", reason, skipped: true };
    }

    const start = now();
    let answer: Attempt<T> | { kind: "fatal"; error: unknown };
    let inputTokens = 0;
    let outputTokens = 0;
    let served: string | undefined;
    let requests = 1;
    try {
      const reply = await withinDeadline(config.timeouts.attemptMs, args.invoke, signal);
      ({ answer, inputTokens, outputTokens, servedModel: served } = reply);
      permit.success();
    } catch (error) {
      if (NoObjectGeneratedError.isInstance(error)) {
        permit.success();
        inputTokens = error.usage?.inputTokens ?? 0;
        outputTokens = error.usage?.outputTokens ?? 0;
        served = servedModel(error.response);
        answer =
          error.finishReason === "content-filter"
            ? { kind: "refused" }
            : { kind: "invalid_output", text: error.text ?? "" };
      } else if (
        error instanceof InvalidEmbeddingError ||
        InvalidResponseDataError.isInstance(error)
      ) {
        permit.success();
        answer = { kind: "invalid_output" };
      } else {
        if (failedBeforeRequest(error)) requests = 0;
        const classified = classifyError(error, now());
        if (classified.type === "transient") {
          permit.failure(classified.retryAfterMs);
          answer = { kind: "transient", reason: classified.reason };
        } else if (classified.type === "result") {
          permit.success();
          answer = classified.error;
        } else {
          permit.release();
          answer = { kind: "fatal", error };
        }
      }
    }
    const mismatch = served !== undefined && served !== modelId;
    const alert = mismatch && unqualified.get(spec) !== reservation.day;
    if (mismatch) {
      unqualified.set(spec, reservation.day);
      answer = { kind: "invalid_output" };
    }
    if (![inputTokens, outputTokens].every((n) => Number.isSafeInteger(n) && n >= 0)) {
      inputTokens = args.tokens;
      outputTokens = 0;
    }
    const cost = costMicros(config.prices[spec], { inputTokens, outputTokens });
    usage.inputTokens += inputTokens;
    usage.outputTokens += outputTokens;
    usage.costMicros += cost;
    await budget.reconcile(reservation, {
      requests,
      tokens: inputTokens + outputTokens,
      costMicros: cost,
    });
    const record: LlmCallRecord = {
      ...base,
      attempt: number,
      servedModel: served,
      modelMismatch: mismatch,
      inputTokens,
      outputTokens,
      costMicros: cost,
      latencyMs: Math.max(0, now() - start),
      outcome: answer.kind === "budget_exhausted" ? "fatal" : answer.kind,
      transientReason: answer.kind === "transient" ? answer.reason : undefined,
    };
    deps.onCall?.(record);
    if (alert) deps.onModelMismatch?.(record);
    if (answer.kind === "fatal") throw answer.error;
    return answer;
  }

  async function total<T>(specs: string[], run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    try {
      return await withinDeadline(config.timeouts.totalMs, run);
    } catch (error) {
      if (error instanceof DOMException && error.name === "TimeoutError")
        throw retry("timeout", specs);
      throw error;
    }
  }

  function port(channel?: ChannelKind): LlmPort {
    return {
      generateObject<T>(input: {
        messages: readonly LlmMessage[];
        schemaName: string;
        jsonSchema: Record<string, unknown>;
        parse: (value: unknown) => T;
        meta: LlmCallMeta;
      }): Promise<Result<{ object: T; model: string; usage: LlmUsage }, LlmError>> {
        const { meta } = input;
        const allowed = sliceFor(meta.agent, channel) === "web" ? routes.slice(0, 1) : routes;
        return total(allowed, async (signal) => {
          const output = Output.object({
            schema: jsonSchema(input.jsonSchema),
            name: input.schemaName,
          });
          let messages = toModelMessages(input.messages);
          const usage = zeroUsage();
          let attempts = 0;
          let reason: TransientReason = "circuit_open";
          for (const spec of allowed) {
            const route = spec === routes[0] ? "primary" : "fallback";
            while (attempts < MAX_MODEL_ATTEMPTS) {
              const answer = await attempt<T>({
                meta,
                channel,
                spec,
                route,
                signal,
                usage,
                number: attempts + 1,
                tokens:
                  Buffer.byteLength(JSON.stringify([messages, input.jsonSchema])) +
                  config.generation.maxOutputTokens,
                invoke: async (abortSignal) => {
                  const result = await generateText({
                    model: models.languageModel(spec),
                    messages,
                    allowSystemInMessages: true,
                    output,
                    maxRetries: 0,
                    include: { responseBody: true },
                    ...config.generation,
                    abortSignal,
                    ...telemetryOptions("keel.llm.generateObject", {
                      agent: meta.agent,
                      promptVersion: meta.promptVersion,
                      model: spec,
                      route,
                    }),
                  });
                  const stats = {
                    inputTokens: result.usage.inputTokens ?? 0,
                    outputTokens: result.usage.outputTokens ?? 0,
                    servedModel: servedModel(result.response),
                  };
                  if (result.finishReason === "content-filter")
                    return { ...stats, answer: { kind: "refused" } };
                  try {
                    return { ...stats, answer: { kind: "ok", value: input.parse(result.output) } };
                  } catch {
                    return { ...stats, answer: { kind: "invalid_output", text: result.text } };
                  }
                },
              });
              if (answer.kind === "ok") return ok({ object: answer.value, model: spec, usage });
              if (answer.kind === "transient") {
                if (!answer.skipped) attempts++;
                reason = answer.reason;
                // A single route (the web slice, or no fallback configured) has nothing to fail
                // over to: spend the second attempt on the same model after a short pause. The
                // breaker still gates it, and a timed-out attempt is not repeated.
                if (
                  allowed.length === 1 &&
                  !answer.skipped &&
                  reason !== "timeout" &&
                  attempts < MAX_MODEL_ATTEMPTS
                ) {
                  await pause(SAME_ROUTE_RETRY_MS, signal);
                  continue;
                }
                break;
              }
              attempts++;
              if (
                answer.kind !== "invalid_output" ||
                answer.text === undefined ||
                attempts >= MAX_MODEL_ATTEMPTS
              )
                return err(businessError(answer));
              messages = [
                ...messages,
                { role: "assistant", content: answer.text.slice(0, REPAIR_TEXT_LIMIT) },
                {
                  role: "user",
                  content: `Your previous reply did not match the "${input.schemaName}" schema. Reply again with only a JSON object that matches the schema.`,
                },
              ];
            }
          }
          throw retry(reason, allowed);
        });
      },

      embed({ texts, purpose, meta }) {
        return total(embeddingSpec ? [embeddingSpec] : [], async (signal) => {
          if (!embedder || !embeddingSpec) throw new Error("createLlm: no embedder configured");
          const usage = zeroUsage();
          const vectors: number[][] = [];
          const limit = (await embedder.maxBatchSize) ?? Infinity;
          if (limit !== Infinity && (!Number.isSafeInteger(limit) || limit < 1))
            throw new Error("invalid embedding batch size");
          for (let index = 0; index < texts.length; index += limit) {
            const batch = texts.slice(index, index + limit);
            const answer = await attempt<number[][]>({
              meta,
              channel,
              spec: embeddingSpec,
              route: "embedding",
              signal,
              usage,
              number: 1,
              tokens: batch.reduce((sum, text) => sum + Buffer.byteLength(text), 0),
              invoke: async (abortSignal) => {
                const response = await embedder.embed(batch, {
                  purpose,
                  signal: abortSignal,
                  telemetry: { agent: meta.agent, promptVersion: meta.promptVersion },
                });
                return {
                  answer: { kind: "ok", value: response.vectors },
                  inputTokens: response.tokens,
                  outputTokens: 0,
                };
              },
            });
            if (answer.kind === "transient") throw retry(answer.reason, [embeddingSpec]);
            if (answer.kind !== "ok") return err(businessError(answer));
            vectors.push(...answer.value);
          }
          return ok({ vectors, model: embeddingSpec, usage });
        });
      },
    };
  }

  return { config: structuredClone(config), budget, breaker, forChannel: port, ...port() };
}
