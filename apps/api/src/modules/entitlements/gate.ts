import type { Capability } from './lifecycle.js';
import type { EntitlementGate } from './service.js';

/** DC-058: bought units also open the gate (only for the capability they were bought for). */
export interface WalletGate { hasWalletBalance(owner: string, capability: Capability): Promise<boolean> }

/**
 * DC-056 hook for paid-feature gates (DC-021 commands, DC-020 voice, DC-045 classification).
 * An owner may use a paid feature if they are on the funded-test-account allow-list (the pre-entitlement
 * switch, still honored) OR a verified store subscription grants the capability right now OR (DC-058) they
 * have bought units for it. Without a gate, only the allow-list applies, which is the behavior before DC-056.
 * This only decides who may TRY: the DC-048/DC-058 reservation right before the provider call decides how much.
 * Free core (tasks, lists, sync, planning) never calls this.
 */
export async function mayUsePaidFeature(allowed: ReadonlySet<string>, gate: EntitlementGate | undefined, owner: string, capability: Capability, wallets?: WalletGate): Promise<boolean> {
  const id = owner.toLowerCase();
  if (allowed.has(id)) return true;
  if (gate && await gate.allows(id, capability)) return true;
  return wallets ? wallets.hasWalletBalance(id, capability) : false;
}
