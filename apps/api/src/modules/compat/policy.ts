/**
 * DC-051: client compatibility policy.
 *
 * Mobile builds are versioned independently from the backend and update
 * asynchronously (Blueprint 16.5). The API therefore keeps a small, configuration-driven
 * policy: which builds it still supports, which single builds it blocks, and which
 * server-side feature switches are on. Nothing here needs a client release to change.
 *
 * Pure functions only; the HTTP wiring is in ./route.ts.
 */
import { ConfigurationError } from '../../config.js';

/** The response contract this API serves. Bump only for a deliberate, announced contract break. */
export const API_CONTRACT_VERSION = 1;

export const PLATFORMS = ['ios', 'android'] as const;
export type Platform = (typeof PLATFORMS)[number];

export const CLIENT_HEADER = 'x-plan-pal-client';
export const CONTRACT_HEADER = 'x-plan-pal-api-contract';

/** A parsed X-Plan-Pal-Client header: `platform/version[/build]`, for example `ios/0.1.0/12`. */
export type ClientInfo = Readonly<{ platform: Platform; version: string; build: string | null; contract: number | null }>;

const CLIENT_PATTERN = /^(ios|android)\/(\d{1,5}\.\d{1,5}\.\d{1,5})(?:\/(\d{1,9}))?$/;
const VERSION_PATTERN = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;

/**
 * Returns null for a missing or malformed header. Both mean "unknown client" and are allowed:
 * the web companion, the test suites and every mobile build that predates this header send none.
 * The strict pattern also keeps the value safe to write to the access log.
 */
export function parseClientHeaders(client: unknown, contract: unknown): ClientInfo | null {
  if (typeof client !== 'string') return null;
  const match = CLIENT_PATTERN.exec(client.trim());
  if (!match) return null;
  const parsedContract = typeof contract === 'string' && /^\d{1,4}$/.test(contract.trim()) ? Number(contract.trim()) : null;
  return Object.freeze({ platform: match[1] as Platform, version: match[2] as string, build: match[3] ?? null, contract: parsedContract });
}

/** Negative, zero or positive, like a sort comparator. Both inputs must match d.d.d. */
export function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let index = 0; index < 3; index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/**
 * Server-side feature switches. Rules:
 * - A flag that guards something NEW defaults to false.
 * - A flag that guards something already shipped defaults to true, so a deployment never removes a feature by accident.
 * - An unknown name in the environment is a startup error (typo protection); an unknown name in a client is simply ignored.
 * - A switch only ever disables the feature it names, and the API answers with the existing 503 PROVIDER_UNAVAILABLE
 *   code, which every shipped build already handles ("you can still work by hand").
 */
export const FLAG_DEFAULTS = Object.freeze({
  /** Audio capture and transcription (POST /transcriptions). Shipped, so on by default. */
  voice_capture: true,
  /** Natural-language command interpretation (POST /commands/interpret). Shipped, so on by default. */
  command_assistant: true,
});
export type FlagName = keyof typeof FLAG_DEFAULTS;
export type Flags = Readonly<Record<FlagName, boolean>>;

/** Which request each flag guards. Confirming or editing an existing draft is never blocked, so no user work is lost. */
export const FLAG_ROUTES: Readonly<Record<FlagName, { method: string; path: string }>> = Object.freeze({
  voice_capture: { method: 'POST', path: '/api/v1/transcriptions' },
  command_assistant: { method: 'POST', path: '/api/v1/commands/interpret' },
});

export type PlatformPolicy = Readonly<{ minimumVersion: string; latestVersion: string; updateUrl: string | null }>;
export type BlockedBuild = Readonly<{ platform: Platform; version: string; build: string | null }>;

export type ClientPolicy = Readonly<{
  contractVersion: number;
  minimumContract: number;
  platforms: Readonly<Record<Platform, PlatformPolicy>>;
  blocked: readonly BlockedBuild[];
  flags: Flags;
}>;

/** Default floor: the first native build. Raising it is a deliberate owner action (docs/runbooks/client-compatibility.md). */
export const DEFAULT_MINIMUM_VERSION = '0.1.0';

type Env = Readonly<Record<string, string | undefined>>;

function version(env: Env, name: string, fallback: string, errors: string[]): string {
  const value = env[name]?.trim();
  if (!value) return fallback;
  if (!VERSION_PATTERN.test(value)) { errors.push(name); return fallback; }
  return value;
}

function storeUrl(env: Env, name: string, errors: string[]): string | null {
  const value = env[name]?.trim();
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('rejected');
    return url.href;
  } catch {
    errors.push(name);
    return null;
  }
}

/** `platform/version` blocks every build of that version; `platform/version/build` blocks one build. Comma separated. */
function blockedBuilds(env: Env, errors: string[]): BlockedBuild[] {
  const entries = (env.CLIENT_BLOCKED_BUILDS ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);
  const blocked: BlockedBuild[] = [];
  for (const entry of entries) {
    const info = parseClientHeaders(entry, undefined);
    if (!info) { errors.push('CLIENT_BLOCKED_BUILDS'); break; }
    blocked.push({ platform: info.platform, version: info.version, build: info.build });
  }
  return blocked;
}

function flags(env: Env, errors: string[]): Flags {
  const result: Record<string, boolean> = { ...FLAG_DEFAULTS };
  for (const entry of (env.FEATURE_FLAGS ?? '').split(',').map((item) => item.trim()).filter(Boolean)) {
    const [name, value, extra] = entry.split('=');
    if (!name || !Object.hasOwn(FLAG_DEFAULTS, name) || extra !== undefined || !['on', 'off'].includes(value ?? '')) {
      errors.push('FEATURE_FLAGS');
      break;
    }
    result[name] = value === 'on';
  }
  return Object.freeze(result) as Flags;
}

/**
 * Reads the policy from the environment. Report names only, never values (same rule as readApiConfig).
 *
 *   CLIENT_MIN_VERSION_IOS / _ANDROID     lowest supported version, default 0.1.0
 *   CLIENT_LATEST_VERSION_IOS / _ANDROID  newest published version, default = minimum (advisory); below the minimum is a startup error
 *   CLIENT_STORE_URL_IOS / _ANDROID       https store page for the update screen, default unset
 *   CLIENT_MIN_API_CONTRACT               lowest API contract number still served, default 1
 *   CLIENT_BLOCKED_BUILDS                 ios/0.1.0/7,android/0.1.0 ...  single bad builds
 *   FEATURE_FLAGS                         voice_capture=off,command_assistant=on
 */
export function readClientPolicy(env: Env): ClientPolicy {
  const errors: string[] = [];
  const platform = (suffix: 'IOS' | 'ANDROID'): PlatformPolicy => {
    const minimumVersion = version(env, `CLIENT_MIN_VERSION_${suffix}`, DEFAULT_MINIMUM_VERSION, errors);
    const latest = version(env, `CLIENT_LATEST_VERSION_${suffix}`, minimumVersion, errors);
    // A latest version below the minimum is a mistake in one of the two settings: fail the start, like every other bad setting.
    if (compareVersions(latest, minimumVersion) < 0) errors.push(`CLIENT_LATEST_VERSION_${suffix}`);
    return { minimumVersion, latestVersion: latest, updateUrl: storeUrl(env, `CLIENT_STORE_URL_${suffix}`, errors) };
  };
  const minimumText = env.CLIENT_MIN_API_CONTRACT?.trim();
  let minimumContract = 1;
  if (minimumText) {
    if (/^\d{1,4}$/.test(minimumText) && Number(minimumText) >= 1 && Number(minimumText) <= API_CONTRACT_VERSION) minimumContract = Number(minimumText);
    else errors.push('CLIENT_MIN_API_CONTRACT');
  }
  const policy: ClientPolicy = {
    contractVersion: API_CONTRACT_VERSION,
    minimumContract,
    platforms: { ios: platform('IOS'), android: platform('ANDROID') },
    blocked: blockedBuilds(env, errors),
    flags: flags(env, errors),
  };
  if (errors.length) throw new ConfigurationError([...new Set(errors)]);
  return Object.freeze(policy);
}

export const DEFAULT_POLICY: ClientPolicy = readClientPolicy({});

export type Verdict =
  | Readonly<{ supported: true }>
  | Readonly<{ supported: false; reason: 'below_minimum' | 'blocked_build' | 'contract_too_old'; platform: Platform; minimumVersion: string; updateUrl: string | null }>;

/** Decides whether this server still serves the client. An unknown client is always served. */
export function evaluateClient(policy: ClientPolicy, client: ClientInfo | null): Verdict {
  if (!client) return { supported: true };
  const platform = policy.platforms[client.platform];
  const refuse = (reason: 'below_minimum' | 'blocked_build' | 'contract_too_old'): Verdict =>
    ({ supported: false, reason, platform: client.platform, minimumVersion: platform.minimumVersion, updateUrl: platform.updateUrl });
  if (compareVersions(client.version, platform.minimumVersion) < 0) return refuse('below_minimum');
  if (policy.blocked.some((entry) => entry.platform === client.platform && entry.version === client.version && (entry.build === null || entry.build === client.build))) {
    return refuse('blocked_build');
  }
  // A client built for a newer contract than this server is served: the backend deploys first, so that is a transient state.
  if (client.contract !== null && client.contract < policy.minimumContract) return refuse('contract_too_old');
  return { supported: true };
}
