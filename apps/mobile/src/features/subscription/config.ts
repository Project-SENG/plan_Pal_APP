import Constants from 'expo-constants';

import { parseProductIds, parseTierNote, type ProductKey } from './model';

type StoreExtra = { products?: string | null; proPlusLimits?: string | null };

/** The store settings baked into this build (app.config.ts `extra.store`). */
export function readStoreConfig(): { productIds: Partial<Record<ProductKey, string>>; proPlusLimits: string | null } {
  const store = (Constants.expoConfig?.extra as { store?: StoreExtra } | undefined)?.store;
  return { productIds: parseProductIds(store?.products), proPlusLimits: parseTierNote(store?.proPlusLimits) };
}
