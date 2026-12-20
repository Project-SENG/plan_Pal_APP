import * as SecureStore from 'expo-secure-store';

import { DEFAULT_CHOICE, parseChoice, type AdsChoice } from '../../../../web/src/features/ads/core';

export type ChoiceStorage = { get(key: string): Promise<string | null>; set(key: string, value: string): Promise<void> };
const secure: ChoiceStorage = { get: key => SecureStore.getItemAsync(key), set: (key, value) => SecureStore.setItemAsync(key, value) };
let storage: ChoiceStorage = secure;
export const setAdsChoiceStorage = (next: ChoiceStorage | null) => { storage = next ?? secure; };

const keyFor = (owner: string) => `planpal.ads.choice.v1.${owner.replace(/[^A-Za-z0-9._-]/g, '-')}`;

/** Any failure reads as the most private choice: ads unset, personalisation off. */
export async function readChoice(owner: string): Promise<AdsChoice> {
  try { return parseChoice(await storage.get(keyFor(owner))); } catch { return DEFAULT_CHOICE; }
}
export async function writeChoice(owner: string, choice: AdsChoice): Promise<boolean> {
  try { await storage.set(keyFor(owner), JSON.stringify(choice)); return true; } catch { return false; }
}
