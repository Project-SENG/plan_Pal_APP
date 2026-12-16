/**
 * DC-029: one place for the size, time, retry and per-owner limits that protect
 * user data and paid provider resources. The upstream tickets keep their own
 * constants (DC-002 field lengths, DC-020 WAV checks, DC-021 per-minute limit);
 * this module repeats them read-only so the operational notes and the tests can
 * name one source, and adds the limits DC-029 introduces.
 *
 * The per-owner limits are reliability and abuse controls that apply to every
 * funded owner equally. They are NOT the funded paid quotas: exact quotas need
 * approved unit economics and an atomic cross-instance ledger (DC-065).
 */
import { ConfigurationError } from '../config.js';
import { MAX_SECONDS, MAX_UPLOAD_BYTES } from '../modules/transcription/wav.js';

export const LIMITS = Object.freeze({
  /** Largest JSON request body any route accepts. The largest contract-valid body is far smaller. */
  jsonBodyBytes: 65_536,
  /** DC-020: multipart upload cap (checked while the body streams in) and decoded audio duration. */
  audioUploadBytes: MAX_UPLOAD_BYTES,
  audioSeconds: MAX_SECONDS,
  /** DC-002: CommandInterpret.text and Transcription.text. */
  commandTextChars: 2000,
  transcriptTextChars: 2000,
  /** Section 12: 20-second server timeout for each model or transcription request, retries included. */
  providerTimeoutMs: 20_000,
  /** Section 12: bounded retries. One retry, only for transient failures, only inside the same 20 s. */
  providerMaxAttempts: 2,
  /**
   * Voice is the exception: the voice page promises "Your recording is sent once to OpenAI"
   * (DC-020 disclosure), so a recording gets exactly one attempt. Retrying voice needs that
   * text changed first (shared decision recorded in docs/evidence/dc029/handoff.md).
   */
  transcriptionMaxAttempts: 1,
  providerRetryBackoffMs: 250,
  /** Never start a retry with less than this much of the 20 s left. */
  providerMinRetryBudgetMs: 2_000,
  /** Per-owner limits for provider-backed requests (rolling windows, per API instance). */
  transcriptionsPerMinute: 6,
  transcriptionsPerDay: 300,
  commandsPerMinute: 10,
  commandsPerDay: 500,
});

export type OwnerLimits = Readonly<{ perMinute: number; perDay: number }>;

/**
 * Optional overrides for the per-owner limits. Unset keeps the default. Bad
 * values stop startup and name the variable only, never the value.
 */
export function readOwnerLimits(env: Readonly<Record<string, string | undefined>>) {
  const errors: string[] = [];
  const read = (name: string, fallback: number, max: number) => {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    const value = /^\d{1,7}$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isInteger(value) || value < 1 || value > max) { errors.push(name); return fallback; }
    return value;
  };
  const transcription = { perMinute: read('TRANSCRIPTIONS_PER_MINUTE', LIMITS.transcriptionsPerMinute, 60), perDay: read('TRANSCRIPTIONS_PER_DAY', LIMITS.transcriptionsPerDay, 100_000) };
  const commands = { perMinute: read('COMMANDS_PER_MINUTE', LIMITS.commandsPerMinute, 120), perDay: read('COMMANDS_PER_DAY', LIMITS.commandsPerDay, 100_000) };
  if (transcription.perDay < transcription.perMinute) errors.push('TRANSCRIPTIONS_PER_DAY');
  if (commands.perDay < commands.perMinute) errors.push('COMMANDS_PER_DAY');
  if (errors.length) throw new ConfigurationError(errors);
  return Object.freeze({ transcription: Object.freeze(transcription), commands: Object.freeze(commands) });
}

const MINUTE = 60_000;
const DAY = 86_400_000;
export type ThrottleWindow = 'minute' | 'day';
export type ThrottleResult = { ok: true } | { ok: false; window: ThrottleWindow; retryAfterSeconds: number };

/**
 * Rolling per-owner request counter: at most `perMinute` in any 60 s and
 * `perDay` in any 24 h. A request is only counted when it is admitted.
 * Memory is bounded: an owner's entry keeps at most `perDay` start times and
 * idle owners are dropped once the map grows past `maxOwners`.
 */
export class OwnerThrottle {
  readonly #starts = new Map<string, number[]>();
  constructor(private readonly limits: OwnerLimits, private readonly maxOwners = 10_000) {}

  take(owner: string, at: number): ThrottleResult {
    const kept = (this.#starts.get(owner) ?? []).filter((t) => at - t < DAY && t <= at);
    const inMinute = kept.filter((t) => at - t < MINUTE);
    if (inMinute.length >= this.limits.perMinute) {
      this.#starts.set(owner, kept);
      return { ok: false, window: 'minute', retryAfterSeconds: Math.max(1, Math.ceil((inMinute[0]! + MINUTE - at) / 1000)) };
    }
    if (kept.length >= this.limits.perDay) {
      this.#starts.set(owner, kept);
      return { ok: false, window: 'day', retryAfterSeconds: Math.max(1, Math.ceil((kept[0]! + DAY - at) / 1000)) };
    }
    kept.push(at);
    this.#starts.delete(owner); // re-insert: Map order then tracks the most recent use
    this.#starts.set(owner, kept);
    if (this.#starts.size > this.maxOwners) this.#sweep(at);
    return { ok: true };
  }

  get trackedOwners() { return this.#starts.size; }

  #sweep(at: number) {
    for (const [owner, starts] of this.#starts) {
      if (this.#starts.size <= this.maxOwners) return;
      if (starts.every((t) => at - t >= DAY)) this.#starts.delete(owner);
    }
    // Still too many active owners: drop the least recently used. This can only
    // forget an owner's count (fail open for one owner), never block anyone else.
    for (const owner of this.#starts.keys()) {
      if (this.#starts.size <= this.maxOwners) return;
      this.#starts.delete(owner);
    }
  }
}

/** Failures worth one more attempt: the request never reached the model or a gateway dropped it. */
export function isTransientFailure(outcome: { kind: string; httpStatus?: number | null }) {
  if (outcome.kind !== 'error') return false;
  const status = outcome.httpStatus ?? null;
  return status === null || status === 502 || status === 503 || status === 504;
}

export interface RetryOptions {
  timeoutMs: number;
  maxAttempts?: number;
  backoffMs?: number;
  minBudgetMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Calls `attempt` with the time left of ONE overall deadline. A transient
 * failure is retried at most `maxAttempts - 1` times, after a short pause, and
 * only while enough of the deadline remains. A timeout, a refusal, an output,
 * a 4xx (including the provider's own 429) or a 500 is returned as it is.
 */
export async function withBoundedRetry<T extends { kind: string; httpStatus?: number | null }>(
  attempt: (timeoutMs: number) => Promise<T>, options: RetryOptions,
): Promise<T> {
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const maxAttempts = options.maxAttempts ?? LIMITS.providerMaxAttempts;
  const backoff = options.backoffMs ?? LIMITS.providerRetryBackoffMs;
  const minBudget = options.minBudgetMs ?? LIMITS.providerMinRetryBudgetMs;
  const deadline = now() + options.timeoutMs;
  for (let tries = 1; ; tries++) {
    const outcome = await attempt(Math.max(1, deadline - now()));
    if (tries >= maxAttempts || !isTransientFailure(outcome)) return outcome;
    if (deadline - now() - backoff < minBudget) return outcome;
    await sleep(backoff);
  }
}
