/** Store pages for the update screen. The owner sets them in the EAS environment (docs/runbooks/client-compatibility.md). */
export type CompatConfig = Readonly<{ storeUrlIos: string | null; storeUrlAndroid: string | null }>;

export function readCompatConfig(extra: unknown): CompatConfig {
  const compat = (extra as { compat?: Record<string, unknown> } | null | undefined)?.compat;
  const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : null);
  return { storeUrlIos: text(compat?.['storeUrlIos']), storeUrlAndroid: text(compat?.['storeUrlAndroid']) };
}
