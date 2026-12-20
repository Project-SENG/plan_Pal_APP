import { ConfigurationError } from '../../config.js';
import { PLATFORMS, type Platform } from '../entitlements/lifecycle.js';
import type { Catalog } from '../templates/catalog.js';

/** Store product (per platform) to the DC-072 pack id it unlocks. */
export type PackProducts = ReadonlyMap<string, string>;
export const packProductKey = (platform: Platform, productId: string) => `${platform}:${productId}`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * STORE_TEMPLATE_PACKS: comma-separated `platform:product_id=pack_id`, for example
 * `apple:example.pack.one=<pack uuid>,google:example.pack.one=<pack uuid>`. The pack id is the DC-072 catalog id. Every product is a
 * NON-CONSUMABLE store product. A product that is not listed unlocks nothing. Product ids are the owner's decisions (DC-055); none is
 * built in. A bad entry (shape, a repeated product, two products for one pack on one platform) stops startup and names the variable only.
 */
export function readPackProducts(env: Readonly<Record<string, string | undefined>>): PackProducts {
  const map = new Map<string, string>();
  const raw = (env.STORE_TEMPLATE_PACKS ?? '').trim();
  if (!raw) return map;
  const seen = new Set<string>();
  for (const entry of raw.split(',').map((item) => item.trim()).filter(Boolean)) {
    const match = /^(apple|google):([A-Za-z0-9._:-]{1,150})=([0-9A-Fa-f-]{36})$/.exec(entry);
    const pack = match?.[3]!.toLowerCase();
    if (!match || !PLATFORMS.includes(match[1] as Platform) || !pack || !UUID.test(pack)) throw new ConfigurationError(['STORE_TEMPLATE_PACKS']);
    const key = packProductKey(match[1] as Platform, match[2]!);
    const packKey = `${match[1]}:${pack}`;
    if (map.has(key) || seen.has(packKey)) throw new ConfigurationError(['STORE_TEMPLATE_PACKS']);
    seen.add(packKey);
    map.set(key, pack);
  }
  return map;
}

/** Every listed pack must exist in the DC-072 catalog and be a paid pack (a free pack needs no purchase). Names the variable only. */
export function assertPackProducts(products: PackProducts, catalog: Catalog): void {
  for (const pack of products.values()) {
    const found = catalog.byId.get(pack);
    if (!found || found.latest.access !== 'paid') throw new ConfigurationError(['STORE_TEMPLATE_PACKS']);
  }
}
