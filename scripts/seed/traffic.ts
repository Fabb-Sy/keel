/**
 * Synthetic inbound chat traffic against the local web chat (PRD FR-03a), for load, RSS and quota
 * tests. Replays multi-turn conversations (Indonesian, English, code-switching, opt-out, admin
 * requests, handoff, noise) at a fixed average rate. Only loopback targets are allowed: never
 * drive load through the public ingress.
 *
 *   pnpm exec tsx scripts/seed/traffic.ts --dry-run --messages 20
 *   pnpm exec tsx scripts/seed/traffic.ts --send --base-url http://127.0.0.1:3000 --rate 30 --minutes 60
 *
 * `--llm` labels the run (mock | ollama | live) in the report. The runtime chooses its model route
 * from its own env (`LLM_DEFAULT_MODEL`, ...), so start it with the matching configuration.
 */
import { parseArgs } from "node:util";
import {
  planTraffic,
  runTraffic,
  TrafficTargetError,
} from "../../apps/runtime/src/commands/index.js";

const { values } = (() => {
  try {
    return parseArgs({
      options: {
        "base-url": { type: "string", default: "http://127.0.0.1:3000" },
        rate: { type: "string", default: "12" },
        messages: { type: "string" },
        minutes: { type: "string", default: "5" },
        concurrency: { type: "string", default: "4" },
        seed: { type: "string", default: "traffic" },
        llm: { type: "string", default: "mock" },
        "dry-run": { type: "boolean", default: false },
        send: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
      },
    });
  } catch {
    process.stderr.write(
      "Invalid traffic options. Use --send for loopback replay or omit it for a dry run.\n",
    );
    process.exit(64);
  }
})();

const number = (name: string, value: string | undefined): number => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    process.stderr.write(`--${name} must be a positive number\n`);
    process.exit(64);
  }
  return parsed;
};

if (!["mock", "ollama", "live"].includes(values.llm)) {
  process.stderr.write("--llm must be mock, ollama or live\n");
  process.exit(64);
}

const rate = number("rate", values.rate);
const messages =
  values.messages === undefined
    ? Math.round(rate * number("minutes", values.minutes))
    : Math.round(number("messages", values.messages));

try {
  const plan = planTraffic({
    seed: values.seed,
    messages,
    ratePerMinute: rate,
    concurrency: Math.round(number("concurrency", values.concurrency)),
  });

  const report = await runTraffic({
    plan,
    baseUrl: values["base-url"],
    dryRun: !values.send || values["dry-run"],
    log: (line) => !values.json && process.stdout.write(`${line}\n`),
  });
  const summary = {
    dryRun: !values.send || values["dry-run"],
    llm: values.llm,
    ratePerMinute: rate,
    ...report,
  };
  if (values.json) process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  else console.dir(summary, { depth: 3 });
} catch (error) {
  if (error instanceof TrafficTargetError) {
    process.stderr.write(`${error.message}\n`);
    process.exit(64);
  }
  process.stderr.write(
    "traffic failed, check rate (up to 600), messages (up to 100000) and concurrency (1 to 100)\n",
  );
  process.exitCode = 1;
}
