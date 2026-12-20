import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { SubscriptionApi } from './api';
import { buildPlans, canBuy, offeredKey, type Entitlement, type Platform, type Plan, type ProductKey, type StoreProduct } from './model';
import { PurchasesUnavailableError, type PurchaseProvider } from './purchases';

export type Status = 'loading' | 'ready' | 'unavailable';
export type Busy = null | 'buying' | 'restoring';

const MESSAGES = {
  unavailable: 'Subscriptions are not available right now. Everything free still works.',
  notVerified: 'We could not verify this purchase. If you were charged, tap Restore purchases in a few minutes. You are not charged twice.',
  verifyDown: 'We cannot check your purchase right now. If you were charged, tap Restore purchases later. You are not charged twice.',
  nothingToRestore: 'No earlier purchase was found for this store account.',
  pending: 'Your purchase is waiting for approval from the store. Paid features turn on when it is approved.',
  noPurchases: 'Purchases are not available in this build yet.',
  wrongPlatform: 'This purchase can only be made from the matching app store.',
} as const;

/** Loads the account's entitlement and the store prices, and runs buy and restore. Never grants anything itself. */
export function useSubscription(options: {
  api: SubscriptionApi | null;
  provider: PurchaseProvider | null;
  productIds: Readonly<Partial<Record<ProductKey, string>>>;
  device: Platform | null;
  proPlusLimits?: string | null;
}) {
  const { api, provider, productIds, device, proPlusLimits = null } = options;
  const [status, setStatus] = useState<Status>('loading');
  const [entitlement, setEntitlement] = useState<Entitlement | null>(null);
  const [products, setProducts] = useState<StoreProduct[]>([]);
  const [busy, setBusy] = useState<Busy>(null);
  const [message, setMessage] = useState<string | null>(null);
  const busyRef = useRef<Busy>(null);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  const load = useCallback(async () => {
    if (!api) { setStatus('unavailable'); return; }
    setStatus('loading');
    try {
      const [view, list] = await Promise.all([
        api.read(),
        provider && Object.keys(productIds).length > 0 ? provider.getProducts(productIds).catch(() => []) : Promise.resolve([] as StoreProduct[]),
      ]);
      if (!alive.current) return;
      setEntitlement(view);
      setProducts(list);
      setStatus('ready');
    } catch {
      if (alive.current) setStatus('unavailable');
    }
  }, [api, provider, productIds]);
  useEffect(() => { void load(); }, [load]);

  const plans: Plan[] = useMemo(() => buildPlans(products, proPlusLimits), [products, proPlusLimits]);

  const run = useCallback(async (kind: Exclude<Busy, null>, work: () => Promise<string | null>) => {
    if (busyRef.current) return; // one purchase action at a time
    busyRef.current = kind;
    setBusy(kind);
    setMessage(null);
    try {
      const result = await work();
      if (alive.current) setMessage(result);
    } catch (error) {
      if (alive.current) setMessage(error instanceof PurchasesUnavailableError ? MESSAGES.noPurchases : failure(error));
    } finally {
      busyRef.current = null;
      if (alive.current) setBusy(null);
    }
  }, []);

  const buy = useCallback((key: ProductKey) => run('buying', async () => {
    if (!api || !provider || !entitlement) return MESSAGES.unavailable;
    // An existing subscriber, or a purchase in progress, is never sent to the store sheet again.
    if (!canBuy(entitlement)) return null;
    const product = products.find((item) => item.productKey === key);
    if (!product || !offeredKey(plans, key)) return MESSAGES.unavailable;
    if (device && provider.platform !== device) return MESSAGES.wrongPlatform;
    const outcome = await provider.purchase(product.productId, entitlement.account_binding_token);
    if (outcome === 'cancelled') return null;
    if (outcome === 'pending') { setEntitlement({ ...entitlement, state: 'pending' }); return MESSAGES.pending; }
    const verified = await api.verify(outcome);
    if (alive.current) setEntitlement(verified);
    if (verified.tier === 'free') return MESSAGES.notVerified; // not finished: the store may still refund it
    await provider.finish(outcome).catch(() => undefined);
    return 'Thank you. Your plan is active on all your devices.';
  }), [api, provider, entitlement, products, plans, device, run]);

  // A purchase the store completes later is verified the same way, and finished only when the server grants it.
  useEffect(() => {
    if (!api || !provider?.onPurchaseUpdate) return undefined;
    return provider.onPurchaseUpdate((proof) => {
      void run('buying', async () => {
        const verified = await api.verify(proof);
        if (alive.current) setEntitlement(verified);
        if (verified.tier === 'free') return MESSAGES.notVerified;
        await provider.finish(proof).catch(() => undefined);
        return 'Thank you. Your plan is active on all your devices.';
      });
    });
  }, [api, provider, run]);

  const restore = useCallback(() => run('restoring', async () => {
    if (!api || !provider) return MESSAGES.unavailable;
    const proofs = await provider.restore();
    if (proofs.length === 0) return MESSAGES.nothingToRestore;
    const verified = await api.restore(proofs);
    if (alive.current) setEntitlement(verified);
    return verified.tier === 'free' ? MESSAGES.nothingToRestore : 'Your plan is restored.';
  }), [api, provider, run]);

  return { status, entitlement, plans, busy, message, buy, restore, reload: load, purchasesAvailable: provider !== null && plans.length > 0 };
}

function failure(error: unknown): string {
  const status = (error as { status?: unknown } | null)?.status;
  if (status === 503) return MESSAGES.verifyDown;
  if (status === 429) return 'Too many tries. Wait a moment and try again.';
  if (status === 422) return MESSAGES.notVerified;
  return MESSAGES.verifyDown;
}
