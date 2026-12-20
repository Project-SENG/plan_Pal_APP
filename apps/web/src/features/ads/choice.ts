import { DEFAULT_CHOICE, parseChoice, type AdsChoice } from './core';

const key = (owner: string) => `planpal.ads.choice.v1:${owner}`;

/** The person's ad choice, kept in this browser for this account. Every failure falls back to the most private value (PRV-04). */
export function readChoice(storage: Pick<Storage, 'getItem'> | null, owner: string): AdsChoice {
  try { return parseChoice(storage?.getItem(key(owner)) ?? null); } catch { return DEFAULT_CHOICE; }
}

/** True when the choice was saved. False means it was not, and the caller must show the previous (or private) value. */
export function writeChoice(storage: Pick<Storage, 'setItem'> | null, owner: string, choice: AdsChoice): boolean {
  try { if (!storage) return false; storage.setItem(key(owner), JSON.stringify(choice)); return true; } catch { return false; }
}

export function clearChoice(storage: Pick<Storage, 'removeItem'> | null, owner: string) {
  try { storage?.removeItem(key(owner)); } catch { /* nothing to clear */ }
}
