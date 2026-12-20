/**
 * DC-068: the pure rules of the credit wallet and the top-up purchase. No React, no network, no store SDK.
 *
 * Balances come only from the server (GET /api/v1/wallet, DC-067). This file never adds or removes units. A purchase
 * changes the wallet only when the server returns its wallet in the purchase response.
 *
 * Not decided in code (owner decisions, see docs/evidence/dc068/handoff.md):
 * - Daily AI cap: whether purchased credits bypass the plan's daily cap. The plan allowance is not shown here yet, so
 *   this screen shows only purchased credits.
 * - Real pack ids and sizes (DC-055). The build has no pack catalogue, so no packs are offered until one is supplied.
 */
import type { Platform } from '../subscription/model';
import { COPY } from './copy';

export type Unit = 'ai_job' | 'audio_second';
export const UNITS: readonly Unit[] = ['ai_job', 'audio_second'];

export type Balances = Readonly<Record<Unit, number>>;
export type WalletEntry = Readonly<{ kind: 'grant' | 'debit' | 'revoke'; unit: Unit; units: number; at: string }>;
export type WalletView = Readonly<{ balances: Balances; entries: readonly WalletEntry[] }>;

/** One pack in the STORE_TOPUPS shape (`platform:product_id=unit:units`, docs/runbooks/topup-wallet.md, PR #93). */
export type Pack = Readonly<{ id: string; platform: Platform; unit: Unit; amount: number }>;

/** What the server answers for a submitted purchase (POST /api/v1/wallet/purchases). */
export type PurchaseOutcome = 'granted' | 'duplicate' | 'pending' | 'refunded';
export type StoreFinish = 'done' | 'on_device' | 'retrying' | 'not_needed';
export type PurchaseResult = Readonly<{ outcome: PurchaseOutcome; store_finish: StoreFinish; wallet: WalletView }>;

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isUnit = (value: unknown): value is Unit => value === 'ai_job' || value === 'audio_second';

/** Reads the wallet answer. Returns null for anything else, so a bad answer never shows as a balance. */
export function parseWallet(value: unknown): WalletView | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  const balances = v['balances'] as Record<string, unknown> | undefined;
  if (!balances || !isCount(balances['ai_job']) || !isCount(balances['audio_second']) || !Array.isArray(v['entries'])) return null;
  const entries: WalletEntry[] = [];
  for (const raw of v['entries'] as unknown[]) {
    const e = raw as Record<string, unknown>;
    if (!['grant', 'debit', 'revoke'].includes(e['kind'] as string) || !isUnit(e['unit']) || !isCount(e['units']) || typeof e['at'] !== 'string') return null;
    entries.push({ kind: e['kind'] as WalletEntry['kind'], unit: e['unit'], units: e['units'], at: e['at'] });
  }
  return { balances: { ai_job: balances['ai_job'], audio_second: balances['audio_second'] }, entries };
}

/** Reads the purchase answer, or returns null when it does not match the contract. */
export function parsePurchaseResult(value: unknown): PurchaseResult | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  const outcomes = ['granted', 'duplicate', 'pending', 'refunded'];
  const finishes = ['done', 'on_device', 'retrying', 'not_needed'];
  const wallet = parseWallet(v['wallet']);
  if (!outcomes.includes(v['outcome'] as string) || !finishes.includes(v['store_finish'] as string) || !wallet) return null;
  return { outcome: v['outcome'] as PurchaseOutcome, store_finish: v['store_finish'] as StoreFinish, wallet };
}

/**
 * Amount in words. AI requests are counted. Voice time is shown in seconds under a minute, then in whole minutes
 * rounded down, so 59 seconds never shows as "0 min".
 */
export function formatAmount(unit: Unit, amount: number, locale: string): string {
  const number = new Intl.NumberFormat(locale);
  if (unit === 'ai_job') return `${number.format(amount)} ${amount === 1 ? COPY.aiRequest : COPY.aiRequests}`;
  if (amount < 60) return `${number.format(amount)} ${COPY.seconds}`;
  return `${number.format(Math.floor(amount / 60))} ${COPY.minutes}`;
}

/** Packs the device's own store can sell. A pack from another store is never offered on this device. */
export const packsForDevice = (packs: readonly Pack[], device: Platform | null): readonly Pack[] =>
  device === null ? [] : packs.filter((pack) => pack.platform === device);

export type TopUpAccess =
  | { open: true }
  | { open: false; reason: 'no_store' | 'no_provider' | 'no_packs' | 'purchase_pending' };

/**
 * The purchase opens only on a store device, with a purchase provider and a pack catalogue, and with no purchase in
 * flight. There is no wallet opt-in: the wallet is created automatically after a verified top-up.
 */
export function topUpAccess(input: { device: Platform | null; hasProvider: boolean; packCount: number; purchasePending: boolean }): TopUpAccess {
  if (input.device === null) return { open: false, reason: 'no_store' };
  if (!input.hasProvider) return { open: false, reason: 'no_provider' };
  if (input.packCount === 0) return { open: false, reason: 'no_packs' };
  if (input.purchasePending) return { open: false, reason: 'purchase_pending' };
  return { open: true };
}

/** Returns the pack only when the person picked it and the route is open. Nothing is ever bought automatically. */
export function purchaseRequest(packs: readonly Pack[], packId: string | null, access: TopUpAccess): Pack | null {
  if (!access.open || packId === null) return null;
  return packs.find((pack) => pack.id === packId) ?? null;
}

/**
 * The message for each server outcome. Only `granted` and `duplicate` mean the credits are in the wallet. A pending
 * or refunded purchase adds nothing.
 */
export function outcomeMessage(outcome: PurchaseOutcome): string {
  return COPY.outcome[outcome];
}

/** True when no purchased credits are left for a unit, so the person should be told about the no-AI option. */
export const outOfCredits = (balances: Balances): boolean => balances.ai_job === 0 && balances.audio_second === 0;
