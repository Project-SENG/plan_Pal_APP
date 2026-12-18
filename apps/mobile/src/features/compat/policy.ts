import { compareVersions, isVersion } from './version';
import type { ClientInfo } from './clientInfo';
import { compatHeaders } from './clientInfo';
import type { UpgradeDetail } from './store';

export type Platform = 'ios' | 'android';
export type ClientPolicy = Readonly<{
  contract: Readonly<{ current: number; minimum: number }>;
  platforms: Readonly<Record<Platform, Readonly<{ minimumVersion: string; latestVersion: string; updateUrl: string | null }>>>;
  /** Only boolean entries are kept, so a flag this build does not know is ignored, never an error. */
  flags: Readonly<Record<string, boolean>>;
  serverVerdict: 'supported' | 'update_required' | 'unknown';
}>;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The reserved host a placeholder store link uses (RFC 2606: it can never resolve). */
const PLACEHOLDER_SUFFIX = '.invalid';

/** An https link to a real store page, or null. The placeholder from app.config.ts is not a link. */
export function usableStoreUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'https:' || url.username || url.password || url.hostname.endsWith(PLACEHOLDER_SUFFIX)) return null;
    return url.href;
  } catch {
    return null;
  }
}

function platformPolicy(value: unknown) {
  if (!isRecord(value) || !isVersion(value['minimum_version'])) return null;
  const latest = isVersion(value['latest_version']) ? value['latest_version'] : value['minimum_version'];
  return { minimumVersion: value['minimum_version'], latestVersion: latest, updateUrl: usableStoreUrl(value['update_url']) };
}

/** Returns null unless the answer has the documented shape. Extra fields and unknown flags are ignored. */
export function parsePolicy(value: unknown): ClientPolicy | null {
  if (!isRecord(value) || !isRecord(value['contract']) || !isRecord(value['platforms'])) return null;
  const { current, minimum } = value['contract'];
  const ios = platformPolicy(value['platforms']['ios']);
  const android = platformPolicy(value['platforms']['android']);
  if (typeof current !== 'number' || typeof minimum !== 'number' || !ios || !android) return null;
  const flags: Record<string, boolean> = {};
  if (isRecord(value['flags'])) for (const [name, flag] of Object.entries(value['flags'])) if (typeof flag === 'boolean') flags[name] = flag;
  const status = isRecord(value['client']) ? value['client']['status'] : undefined;
  return {
    contract: { current, minimum },
    platforms: { ios, android },
    flags,
    serverVerdict: status === 'supported' || status === 'update_required' ? status : 'unknown',
  };
}

/** The update detail when this build must update, else null. The server's verdict counts (it knows blocked builds). */
export function upgradeDetail(policy: ClientPolicy, info: ClientInfo | null, configuredUrl: string | null): UpgradeDetail | null {
  if (!info) return null;
  const platform = policy.platforms[info.platform];
  const below = compareVersions(info.version, platform.minimumVersion) < 0;
  if (!below && policy.serverVerdict !== 'update_required') return null;
  return { minimumVersion: platform.minimumVersion, updateUrl: platform.updateUrl ?? usableStoreUrl(configuredUrl), reason: below ? 'below_minimum' : 'blocked_build' };
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * Reads the public policy once. Any failure (offline, timeout, odd answer) returns null: the app then
 * works as before, and the first API call is still refused with 426 if this build is unsupported.
 */
export async function fetchPolicy(apiUrl: string, info: ClientInfo | null, fetchImpl: Fetch = (input, init) => fetch(input, init), timeoutMs = 5000): Promise<ClientPolicy | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${apiUrl}/api/v1/client-policy`, {
      method: 'GET',
      headers: { Accept: 'application/json', ...compatHeaders(info) },
      cache: 'no-store',
      redirect: 'error',
      signal: controller.signal,
    });
    if (!response.ok) return null;
    return parsePolicy(await response.json());
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
