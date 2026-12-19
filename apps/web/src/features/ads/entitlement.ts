import type { EntitlementInput } from './core';

/** Reads the capability list out of GET /api/v1/entitlements (DC-056). Anything unexpected is "unavailable", never "free". */
export function parseEntitlementInput(value: unknown): EntitlementInput {
  if (typeof value !== 'object' || value === null) return { status: 'unavailable', capabilities: [] };
  const list = (value as { entitlements?: unknown }).entitlements;
  if (!Array.isArray(list) || list.some(item => typeof item !== 'string')) return { status: 'unavailable', capabilities: [] };
  return { status: 'ready', capabilities: list as string[] };
}
