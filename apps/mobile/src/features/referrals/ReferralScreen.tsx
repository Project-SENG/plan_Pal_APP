import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Platform as NativePlatform, Share } from 'react-native';

import { BodyText, Button, MetaText, Notice, Page, SectionTitle, Surface, TextField } from '../../components/ui';
import { describeError } from '../api/errors';
import { ApiError } from '../identity/session';
import { useIdentity } from '../identity/IdentityProvider';
import { newIdempotencyKey } from '../planner/time';
import { createSubscriptionApi } from '../subscription/api';
import { deviceStore } from '../subscription/model';
import { getPurchaseProvider } from '../subscription/purchases';
import { createReferralApi } from './api';
import { friendLines, groupCode, normalizeCode, offerLines, PRODUCT_NAME, rewardLines, shareMessage, STORE_NAME, type ReferralStatus, type Redemption } from './model';

type Load = { status: 'loading' } | { status: 'ready'; data: ReferralStatus } | { status: 'unavailable'; message: string };

/** The server's own message for a refused code or reward; a short generic one otherwise. */
function refusal(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 404 && error.code === 'NOT_FOUND') return error.detail ?? 'This invite code is not valid.';
    if ([409, 422].includes(error.status) && error.detail) return error.detail;
    if (error.code === 'RATE_LIMITED') return 'Too many tries. Wait a while and try again.';
  }
  return describeError(error);
}

/**
 * DC-061: invite friends and see what that earned. Every count, discount and price on this screen is the server's.
 * Sharing uses the phone's share sheet: Plan Pal never reads the contacts list.
 */
export function ReferralScreen() {
  const { identity } = useIdentity();
  const request = useMemo(() => (identity ? (path: string, init?: RequestInit) => identity.request(path, init) : null), [identity]);
  const api = useMemo(() => (request ? createReferralApi(request) : null), [request]);
  const provider = getPurchaseProvider();
  const device = deviceStore(NativePlatform.OS);
  const [load, setLoad] = useState<Load>({ status: 'loading' });
  const [territory, setTerritory] = useState<string | null>(null);
  const [typed, setTyped] = useState('');
  const [message, setMessage] = useState<{ tone: 'info' | 'error'; text: string } | null>(null);
  const [busy, setBusy] = useState<null | 'code' | 'redeem' | 'store'>(null);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  // Offers follow the store account's country, not the device region. Without a store library there is none.
  useEffect(() => {
    let live = true;
    void (provider?.storefront?.() ?? Promise.resolve(null)).then((value) => { if (live) setTerritory(value && /^[A-Z]{2,3}$/.test(value) ? value : null); }, () => undefined);
    return () => { live = false; };
  }, [provider]);

  const reload = useCallback(async () => {
    if (!api) return;
    try {
      const data = await api.status(device && territory ? { platform: device, territory } : null);
      if (alive.current) setLoad({ status: 'ready', data });
    } catch (error) {
      if (!alive.current) return;
      const off = error instanceof ApiError && error.status === 404;
      setLoad({ status: 'unavailable', message: off ? 'Invites are not available yet. Everything else works as usual.' : describeError(error) });
    }
  }, [api, device, territory]);
  useEffect(() => { void reload(); }, [reload]);

  const share = async (data: ReferralStatus) => {
    try { await Share.share({ message: shareMessage(data) }); } catch { setMessage({ tone: 'error', text: 'Sharing did not open. You can read your code out instead.' }); }
  };

  const submitCode = async () => {
    if (!api || busy) return;
    const code = normalizeCode(typed);
    if (!code) { setMessage({ tone: 'error', text: 'An invite code has 10 letters and numbers.' }); return; }
    setBusy('code');
    try {
      await api.enterCode(code);
      setTyped('');
      setMessage({ tone: 'info', text: 'Invite code saved. It helps your friend once you subscribe and keep your plan.' });
      await reload();
    } catch (error) {
      setMessage({ tone: 'error', text: refusal(error) });
    } finally { if (alive.current) setBusy(null); }
  };

  const canRedeemHere = Boolean(device && territory && provider?.purchaseWithOffer);

  const reserve = async (productKey: Redemption['product_key']) => {
    if (!api || !device || !territory || busy) return;
    setBusy('redeem');
    try {
      await api.redeem({ platform: device, productKey, territory, idempotencyKey: newIdempotencyKey() });
      setMessage(null);
      await reload();
    } catch (error) {
      setMessage({ tone: 'error', text: refusal(error) });
    } finally { if (alive.current) setBusy(null); }
  };

  /** Opens the store with the reserved offer. The store shows the final price; the server confirms from the store's own record. */
  const continueInStore = async (r: Redemption) => {
    if (!request || !api || !provider?.purchaseWithOffer || busy) return;
    setBusy('store');
    try {
      const subscription = createSubscriptionApi(request);
      const binding = (await subscription.read()).account_binding_token;
      const offer = await api.redeem({ platform: r.platform, productKey: r.product_key, territory: territory ?? '', idempotencyKey: newIdempotencyKey() });
      const result = await provider.purchaseWithOffer(r.store_product_id, binding, { offerRef: r.offer_ref, reservationId: r.id, authorization: offer.authorization });
      if (result === 'cancelled') setMessage({ tone: 'info', text: 'Nothing was bought. Your reward stays reserved until the time shown.' });
      else if (result === 'pending') setMessage({ tone: 'info', text: 'The store is waiting for approval. Your reward stays reserved.' });
      else {
        const verified = await subscription.verify(result);
        // DC-057 rule: finish only a purchase the server granted, so a refused one stays refundable.
        if (verified.tier !== 'free') await provider.finish(result).catch(() => undefined);
        setMessage({ tone: 'info', text: verified.tier !== 'free' ? 'Thank you. The store confirms the reward shortly.' : 'We could not verify this purchase yet. Tap Restore purchases later.' });
      }
      await reload();
    } catch (error) {
      setMessage({ tone: 'error', text: refusal(error) });
    } finally { if (alive.current) setBusy(null); }
  };

  if (!identity) return <Page testID="screen-referrals"><BodyText>Sign in to invite friends.</BodyText></Page>;
  return (
    <Page testID="screen-referrals">
      {load.status === 'loading' ? <BodyText>Loading your invites…</BodyText> : null}
      {load.status === 'unavailable' ? (
        <>
          <Notice tone="info">{load.message}</Notice>
          <Button label="Try again" kind="secondary" onPress={() => void reload()} />
        </>
      ) : null}
      {message ? <Notice tone={message.tone}>{message.text}</Notice> : null}
      {load.status === 'ready' ? (
        <>
          <Surface>
            <SectionTitle>Your invite code</SectionTitle>
            <BodyText>{groupCode(load.data.code)}</BodyText>
            <MetaText>Friends enter it after they sign up, or open your link. Plan Pal never reads your contacts.</MetaText>
            <Button label="Share invite" onPress={() => void share(load.data)} accessibilityHint="Opens your phone's share sheet with your code" />
          </Surface>

          <Surface>
            <SectionTitle>Your friends</SectionTitle>
            {friendLines(load.data).map((line) => <BodyText key={line}>{line}</BodyText>)}
          </Surface>

          <Surface>
            <SectionTitle>Your reward</SectionTitle>
            {rewardLines(load.data).map((line) => <BodyText key={line}>{line}</BodyText>)}
            {load.data.redemption && load.data.reward === 'in_progress' ? (
              <>
                {offerLines(load.data.redemption, new Date()).map((line) => <MetaText key={line}>{line}</MetaText>)}
                {load.data.redemption.state === 'reserved' && canRedeemHere ? (
                  <Button label={busy === 'store' ? 'Opening the store…' : `Continue in ${STORE_NAME[load.data.redemption.platform]}`} disabled={busy !== null}
                    onPress={() => void continueInStore(load.data.redemption!)} />
                ) : null}
              </>
            ) : null}
            {load.data.reward === 'redeemed' ? <MetaText>Your latest reward was redeemed. The next one needs another qualified friend.</MetaText> : null}
            {load.data.reward === 'available' && load.data.campaign === 'blocked' ? (
              <MetaText>Rewards cannot be redeemed in your store yet. Your qualified friends still count.</MetaText>
            ) : null}
            {load.data.reward === 'available' && load.data.campaign !== 'blocked' && !canRedeemHere ? (
              <MetaText>Redeeming rewards is not available in this version of the app yet. Your reward is kept.</MetaText>
            ) : null}
            {load.data.reward === 'available' && load.data.campaign === 'open' && canRedeemHere ? (
              <>
                <MetaText>Choose the monthly plan for your reward. You will see the exact store price before you pay.</MetaText>
                {(['pro_monthly', 'pro_plus_monthly'] as const).map((key) => (
                  <Button key={key} kind="secondary" label={`Use reward on ${PRODUCT_NAME[key]}`} disabled={busy !== null} onPress={() => void reserve(key)} />
                ))}
              </>
            ) : null}
          </Surface>

          {!load.data.used_code ? (
            <Surface>
              <SectionTitle>Got an invite code?</SectionTitle>
              <TextField label="Invite code" nativeID="referral-code" value={typed} onChangeText={setTyped} autoCapitalize="characters"
                returnKeyType="done" onSubmitEditing={() => void submitCode()} />
              <Button label={busy === 'code' ? 'Saving…' : 'Save code'} kind="secondary" disabled={busy !== null || typed.trim().length === 0} onPress={() => void submitCode()} />
              <MetaText>A code can be used once, before your first subscription.</MetaText>
            </Surface>
          ) : null}

          <MetaText>{`Rewards are for monthly Pro and Pro Plus plans, one month each, and count only for friends who subscribe and keep their plan for ${load.data.qualification_days} days.`}</MetaText>
        </>
      ) : null}
    </Page>
  );
}
