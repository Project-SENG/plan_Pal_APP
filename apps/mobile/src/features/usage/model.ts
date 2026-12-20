/**
 * DC-068: the pure rules of the usage dashboard and the top-up purchase. No React, no network, no store SDK.
 *
 * Inputs come from the caller (a server contract later, local fixtures for now). Nothing here grants access or
 * changes a balance on the server. A purchase only adds credits to the local view when the store reports success.
 */
import type { Platform } from '../subscription/model';
import { COPY } from './copy';

export type Unit = 'ai_job' | 'audio_second';
export const UNITS: readonly Unit[] = ['ai_job', 'audio_second'];
export type Tier = 'free' | 'pro' | 'pro_plus';

export type Meter = Readonly<{
  /** Used and allowed in the current plan period. */
  used: number;
  limit: number;
  /** Used today and the daily cap, when the plan sets one. */
  dailyUsed: number;
  dailyCap: number | null;
}>;

export type UsageSnapshot = Readonly<{
  tier: Tier;
  adFree: boolean;
  billingPeriod: 'month' | 'year' | null;
  /** ISO date when the plan allowance resets, or null when not known. */
  resetAt: string | null;
  meters: Readonly<Record<Unit, Meter>>;
  /** Purchased credits, per unit. Separate from the plan allowance. */
  wallet: Readonly<Record<Unit, number>>;
}>;

/** One store product, shaped like an entry of the server's STORE_TOPUPS catalogue (`platform:product_id=unit:units`). */
export type Pack = Readonly<{ id: string; platform: Platform; unit: Unit; amount: number; priceText: string | null }>;
export type PurchaseOutcome = 'succeeded' | 'pending' | 'cancelled' | 'refunded' | 'failed';

const numberText = (value: number, locale: string) => new Intl.NumberFormat(locale).format(value);

/** One amount in words: AI requests are counted, voice is shown in whole minutes. */
export function formatAmount(unit: Unit, amount: number, locale: string): string {
  if (unit === 'audio_second') return `${numberText(Math.floor(amount / 60), locale)} min`;
  return `${numberText(amount, locale)} ${amount === 1 ? COPY.aiRequest : COPY.aiRequests}`;
}

/** What is left of the plan allowance right now: the monthly room, capped by today's room when a daily cap exists. */
export function planRemaining(meter: Meter): number {
  const monthly = Math.max(0, meter.limit - meter.used);
  if (meter.dailyCap === null) return monthly;
  return Math.min(monthly, Math.max(0, meter.dailyCap - meter.dailyUsed));
}

/** Everything the person can spend on this unit: plan allowance plus purchased credits. */
export function available(snapshot: UsageSnapshot, unit: Unit): number {
  return planRemaining(snapshot.meters[unit]) + snapshot.wallet[unit];
}

export type BalanceView = Readonly<{
  unit: Unit;
  title: string;
  usedText: string;
  remainingText: string;
  percentUsed: number;
  resetText: string;
  dailyText: string | null;
}>;

function resetText(snapshot: UsageSnapshot, locale: string): string {
  if (!snapshot.resetAt) return COPY.resetUnknown;
  const date = new Date(snapshot.resetAt).toLocaleDateString(locale, { day: 'numeric', month: 'long', year: 'numeric' });
  const base = COPY.resetOn(date);
  return snapshot.billingPeriod === 'year' ? `${base} ${COPY.yearlyReset}` : base;
}

export function buildBalances(snapshot: UsageSnapshot, locale: string): BalanceView[] {
  return UNITS.map((unit) => {
    const meter = snapshot.meters[unit];
    const title = unit === 'ai_job' ? COPY.aiRequests : COPY.voiceTime;
    const usedText = COPY.usedThisPeriod(formatAmount(unit, meter.used, locale), formatAmount(unit, meter.limit, locale));
    const percentUsed = meter.limit > 0 ? Math.min(100, Math.round((meter.used / meter.limit) * 100)) : 0;
    const dailyText = meter.dailyCap === null ? null : COPY.dailyLimit(meter.dailyUsed, meter.dailyCap);
    const remainingText = COPY.remaining(formatAmount(unit, available(snapshot, unit), locale));
    return { unit, title, usedText, remainingText, percentUsed, resetText: resetText(snapshot, locale), dailyText };
  });
}

/** Ads depend only on the plan. Buying credits never removes them. */
export const showAds = (snapshot: UsageSnapshot): boolean => !snapshot.adFree;

export type TopUpAccess =
  | { open: true }
  | { open: false; reason: 'no_store' | 'purchase_pending' };

/** Packs the device's own store can sell. A product from another store is never offered on this device. */
export const packsForDevice = (packs: readonly Pack[], device: Platform | null): readonly Pack[] =>
  device === null ? [] : packs.filter((pack) => pack.platform === device);

/**
 * The purchase route opens only on a store device with no purchase in flight. There is no wallet switch: the wallet
 * is created automatically after a verified top-up.
 */
export function topUpAccess(input: { device: Platform | null; purchasePending: boolean }): TopUpAccess {
  if (input.device === null) return { open: false, reason: 'no_store' };
  if (input.purchasePending) return { open: false, reason: 'purchase_pending' };
  return { open: true };
}

/** Returns the pack only when the person picked it, confirmed it and the route is open. Nothing is ever bought automatically. */
export function purchaseRequest(packs: readonly Pack[], packId: string | null, confirmed: boolean, access: TopUpAccess): Pack | null {
  if (!access.open || !confirmed || packId === null) return null;
  return packs.find((pack) => pack.id === packId) ?? null;
}

/** Credits change only on a successful store result. Every other outcome leaves the balance as it was. */
export function applyPurchase(wallet: UsageSnapshot['wallet'], pack: Pack, outcome: PurchaseOutcome): { wallet: UsageSnapshot['wallet']; message: string } {
  if (outcome !== 'succeeded') return { wallet, message: COPY.outcome[outcome] };
  return { wallet: { ...wallet, [pack.unit]: wallet[pack.unit] + pack.amount }, message: COPY.outcome.succeeded };
}

export type AiAttempt =
  | { status: 'empty'; draft: string; message: string }
  | { status: 'sent'; draft: ''; message: string }
  | { status: 'blocked'; draft: string; message: string; canTopUp: boolean; canContinueManually: boolean };

/**
 * Sends the request when there is room. When there is not, the draft comes back unchanged, so a blocked request never
 * loses what the person wrote. Free can keep going without AI; paid plans are offered a top-up instead.
 */
export function attemptAiRequest(draft: string, unit: Unit, snapshot: UsageSnapshot, access: TopUpAccess): AiAttempt {
  if (draft.trim() === '') return { status: 'empty', draft, message: COPY.empty };
  if (available(snapshot, unit) > 0) return { status: 'sent', draft: '', message: COPY.sent };
  const unitName = unit === 'ai_job' ? COPY.aiRequests.toLowerCase() : COPY.voiceTime.toLowerCase();
  return {
    status: 'blocked',
    draft,
    message: COPY.blocked(unitName),
    canTopUp: access.open,
    canContinueManually: snapshot.tier === 'free',
  };
}
