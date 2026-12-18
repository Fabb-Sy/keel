import type { Clock } from "@keel/core";

export type BreakerState = "closed" | "open" | "half_open";

export interface CircuitBreaker {
  /** A permit ties the outcome to this breaker generation, even across a late response. */
  acquire(provider: string): Permit | undefined;
  retryAfterMs(provider: string): number | undefined;
  /** True if a call may go out now. In half-open state only one probe is let through. */
  tryAcquire(provider: string): boolean;
  /** The provider answered (success or a non-transient outcome such as a refusal). */
  recordSuccess(provider: string): void;
  /** A transient failure (timeout, 429, 5xx, connection error). */
  recordFailure(provider: string): void;
  /** Gives back an acquired slot without an outcome (for example a programmer error). */
  release(provider: string): void;
  state(provider: string): BreakerState;
}

interface Permit {
  success(): void;
  failure(retryAfterMs?: number): void;
  release(): void;
}

interface Entry {
  retryAt: number;
  generation: number;
  failures: number;
  openedAt: number | undefined;
  probeInFlight: boolean;
}

/** Per-provider breaker: `failureThreshold` consecutive transient failures open it for `openMs`. */
export function createCircuitBreaker(deps: {
  clock: Clock;
  failureThreshold: number;
  openMs: number;
}): CircuitBreaker {
  const entries = new Map<string, Entry>();
  const entry = (provider: string): Entry => {
    let current = entries.get(provider);
    if (!current) {
      current = {
        generation: 0,
        retryAt: 0,
        failures: 0,
        openedAt: undefined,
        probeInFlight: false,
      };
      entries.set(provider, current);
    }
    return current;
  };
  const now = () => deps.clock.now().getTime();

  const state = (provider: string): BreakerState => {
    const current = entry(provider);
    if (current.openedAt === undefined) return "closed";
    return now() - current.openedAt >= deps.openMs ? "half_open" : "open";
  };

  return {
    state,
    retryAfterMs(provider) {
      const remaining = entry(provider).retryAt - now();
      return remaining > 0 ? remaining : undefined;
    },
    acquire(provider) {
      if (!this.tryAcquire(provider)) return;
      const current = entry(provider);
      const generation = current.generation;
      return {
        success: () => {
          if (generation === current.generation) this.recordSuccess(provider);
        },
        failure: (retryAfterMs) => {
          if (retryAfterMs !== undefined)
            current.retryAt = Math.max(current.retryAt, now() + retryAfterMs);
          if (generation === current.generation) this.recordFailure(provider);
        },
        release: () => {
          if (generation === current.generation) this.release(provider);
        },
      };
    },
    tryAcquire(provider) {
      if (this.retryAfterMs(provider) !== undefined) return false;
      const current = entry(provider);
      switch (state(provider)) {
        case "closed":
          return true;
        case "open":
          return false;
        case "half_open":
          if (current.probeInFlight) return false;
          current.probeInFlight = true;
          return true;
      }
    },
    recordSuccess(provider) {
      const current = entry(provider);
      if (current.openedAt !== undefined && !current.probeInFlight) return;
      if (current.probeInFlight) current.generation++;
      current.failures = 0;
      current.openedAt = undefined;
      current.probeInFlight = false;
    },
    recordFailure(provider) {
      const current = entry(provider);
      if (current.openedAt !== undefined) {
        if (!current.probeInFlight) return;
        current.generation++;
        // A failed probe re-opens the breaker for a full period.
        current.openedAt = now();
        current.probeInFlight = false;
        return;
      }
      current.failures += 1;
      if (current.failures >= deps.failureThreshold) {
        current.generation++;
        current.openedAt = now();
      }
    },
    release(provider) {
      entry(provider).probeInFlight = false;
    },
  };
}
