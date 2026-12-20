import { useEffect, useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { BodyText, Button, MetaText, Notice, Page, SectionTitle, Surface } from '../../components/ui';
import { describeError } from '../api/errors';
import { useLoad } from '../api/useLoad';
import { useTheme } from '../../theme/useTheme';
import type { Platform } from '../subscription/model';
import type { PurchaseProvider } from '../subscription/purchases';
import { COPY } from './copy';
import type { UsageApi } from './api';
import {
  formatAmount,
  formatDay,
  formatQuantity,
  outcomeMessage,
  outOfCredits,
  packsForDevice,
  purchaseRequest,
  topUpAccess,
  UNITS,
  type Pack,
  type PlanUsage,
  type TopUpAccess,
  type Unit,
  type WalletEntry,
  type WalletView,
} from './model';

export type UsageScreenProps = {
  /** Null while the person is signed out. The screen then says so instead of showing a balance. */
  api: UsageApi | null;
  /** The store purchase boundary (DC-057). Null in a build with no store SDK. */
  provider: PurchaseProvider | null;
  device: Platform | null;
  locale: string;
  /** The account binding token from the entitlement. The store must receive it so the server can tie the purchase to this account. */
  bindingToken: () => Promise<string>;
  /** The account's billing period from the entitlement. Used only to word the renewal date. */
  readBillingPeriod?: () => Promise<'monthly' | 'annual' | null>;
  /** Opens the manual task form, which works without AI credits. */
  onAddTask: () => void;
};

const unitTitle = (unit: Unit) => (unit === 'ai_job' ? COPY.aiRequests : COPY.voiceTime);

function entryText(entry: WalletEntry, locale: string): string {
  const amount = formatAmount(entry.unit, entry.units, locale);
  if (entry.kind === 'grant') return COPY.entryGrant(amount);
  if (entry.kind === 'debit') return COPY.entryDebit(amount);
  return COPY.entryRevoke(amount);
}

const accessMessage = (access: Exclude<TopUpAccess, { open: true }>): string =>
  ({ no_store: COPY.noStore, no_provider: COPY.noProvider, no_packs: COPY.noPacks, purchase_pending: COPY.purchasePending })[access.reason];

/**
 * DC-068: the purchased-credit wallet and one-time credit packs. Balances come from the server. A purchase is sent to the
 * server for verification, and the wallet shown is the one the server returns. Plan allowance and daily caps are not
 * shown here because no server route provides them yet (DC-066).
 */
export function UsageScreen({ api, provider, device, locale, bindingToken, readBillingPeriod, onAddTask }: UsageScreenProps) {
  const { state, reload } = useLoad(api ? () => api.readWallet() : null, 'usage-wallet');
  const plan = useLoad(api ? () => api.readUsage() : null, 'usage-plan');
  const packsLoad = useLoad(api ? () => api.readPacks() : null, 'usage-packs');
  const billing = useLoad(api && readBillingPeriod ? readBillingPeriod : null, 'usage-billing');
  // The wallet returned by the last purchase. It is dropped when the loaded wallet changes, so no stale copy stays.
  const [returned, setReturned] = useState<WalletView | null>(null);
  useEffect(() => setReturned(null), [state]);

  const [packId, setPackId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  // On open, purchases the store account already holds are sent to the server again. The server answers a purchase it has
  // already granted with `duplicate`, so resending is safe. Nothing is shown here; the wallet reloads if anything came back.
  useEffect(() => {
    if (!api || !provider) return undefined;
    let live = true;
    void (async () => {
      try {
        const proofs = await provider.restore();
        for (const proof of proofs) {
          if (!live) return;
          try {
            const result = await api.submitPurchase(proof);
            if (result.store_finish === 'on_device') await provider.finish(proof).catch(() => undefined);
          } catch {
            // Left for the next open. The server has not granted this proof, so the balance is unchanged.
          }
        }
        if (live && proofs.length > 0) {
          setReturned(null);
          reload();
        }
      } catch {
        // Restore is unavailable on this device. There is nothing to resend.
      }
    })();
    return () => {
      live = false;
    };
  }, [api, provider, reload]);

  const packs: readonly Pack[] = packsLoad.state.status === 'ready' ? packsLoad.state.data : [];
  const devicePacks = useMemo(() => packsForDevice(packs, device), [packs, device]);
  const access = topUpAccess({ device, hasProvider: provider !== null, packCount: devicePacks.length, purchasePending: busy });
  const selected = devicePacks.find((pack) => pack.id === packId) ?? null;
  const wallet = returned ?? (state.status === 'ready' ? state.data : null);
  const planUsage: PlanUsage | null = plan.state.status === 'ready' ? plan.state.data : null;
  const billingPeriod = billing.state.status === 'ready' ? billing.state.data : null;

  async function handleBuy() {
    const pack = purchaseRequest(devicePacks, packId, access);
    if (!pack || !provider || !api) return;
    setBusy(true);
    setNotice(COPY.purchasing);
    try {
      const token = await bindingToken();
      const proof = await provider.purchase(pack.id, token);
      if (proof === 'cancelled') return setNotice(COPY.cancelled);
      if (proof === 'pending') return setNotice(COPY.outcome.pending);
      // Only the server decides whether credits are granted. The client never adds units itself.
      const result = await api.submitPurchase(proof);
      setReturned(result.wallet);
      // The server asks the device to finish the store transaction only when it is not finished elsewhere.
      if (result.store_finish === 'on_device') await provider.finish(proof).catch(() => undefined);
      setNotice(outcomeMessage(result.outcome));
    } catch (failure) {
      // A server error (for example rate limiting or verification unavailable) keeps its own message. The balance is unchanged.
      setNotice(describeError(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Page testID="screen-usage">
      <SectionTitle>{COPY.title}</SectionTitle>

      <Surface>
        <SectionTitle>{COPY.planTitle}</SectionTitle>
        {api !== null && plan.state.status === 'error' ? <MetaText>{COPY.planUnavailable}</MetaText> : null}
        {planUsage ? (
          <>
            {UNITS.map((unit) => (
              <MetaText key={unit}>
                {COPY.planUsage(unitTitle(unit), formatQuantity(unit, planUsage.units[unit].used, locale), formatQuantity(unit, planUsage.units[unit].allowance, locale))}
              </MetaText>
            ))}
            <MetaText>
              {billingPeriod === 'annual' ? COPY.renewsAnnual(formatDay(planUsage.periodEnd, locale)) : COPY.renews(formatDay(planUsage.periodEnd, locale))}
            </MetaText>
          </>
        ) : null}
      </Surface>

      <Surface>
        <SectionTitle>{COPY.walletTitle}</SectionTitle>
        {api === null ? <Notice tone="info">{COPY.signInToSee}</Notice> : null}
        {api !== null && state.status === 'loading' && wallet === null ? <MetaText>{COPY.walletLoading}</MetaText> : null}
        {api !== null && state.status === 'error' && wallet === null ? (
          <>
            <Notice tone="error">{state.message}</Notice>
            <Button label={COPY.tryAgain} kind="secondary" onPress={reload} />
          </>
        ) : null}
        {wallet ? (
          <>
            <BodyText>{COPY.walletBalances(formatAmount('ai_job', wallet.balances.ai_job, locale), formatAmount('audio_second', wallet.balances.audio_second, locale))}</BodyText>
            {outOfCredits(wallet.balances) ? (
              <>
                <MetaText>{COPY.outOfCredits}</MetaText>
                <Button label={COPY.addTaskYourself} kind="secondary" onPress={onAddTask} />
              </>
            ) : null}
            {wallet.entries.length === 0 ? <MetaText>{COPY.walletEmpty}</MetaText> : null}
            {wallet.entries.length > 0 ? <SectionTitle>{COPY.walletHistory}</SectionTitle> : null}
            {wallet.entries.map((entry, index) => (
              <MetaText key={`${entry.at}-${entry.kind}-${entry.unit}-${index}`}>
                {`${formatDay(entry.at, locale)}: ${entryText(entry, locale)}`}
              </MetaText>
            ))}
          </>
        ) : null}
      </Surface>

      <Surface>
        <SectionTitle>{COPY.buyTitle}</SectionTitle>
        <MetaText>{COPY.buyOneTime}</MetaText>
        {!access.open ? <Notice tone="info">{accessMessage(access)}</Notice> : null}
        {access.open
          ? (['ai_job', 'audio_second'] as const).map((packUnit) => {
              const unitPacks = devicePacks.filter((pack) => pack.unit === packUnit);
              if (unitPacks.length === 0) return null;
              return (
                <View key={packUnit} style={styles.group}>
                  <Text style={styles.label}>{unitTitle(packUnit)}</Text>
                  <View style={styles.row}>
                    {unitPacks.map((pack) => (
                      <Choice
                        key={pack.id}
                        label={`${formatAmount(pack.unit, pack.amount, locale)} · ${COPY.priceFromStore}`}
                        selected={packId === pack.id}
                        onPress={() => setPackId(pack.id)}
                      />
                    ))}
                  </View>
                </View>
              );
            })
          : null}
        {access.open ? (
          <>
            {selected === null ? <MetaText>{COPY.chooseAPack}</MetaText> : null}
            <Button
              label={COPY.buySelected}
              onPress={() => void handleBuy()}
              disabled={selected === null || busy}
              accessibilityHint={COPY.buyOneTime}
            />
          </>
        ) : null}
        {notice ? <Notice tone="info">{notice}</Notice> : null}
      </Surface>
    </Page>
  );
}

function Choice({ label, selected, onPress }: { label: string; selected: boolean; onPress: () => void }) {
  const theme = useTheme();
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityLabel={label}
      accessibilityState={{ checked: selected }}
      onPress={onPress}
      style={[
        styles.choice,
        { minHeight: theme.touchTarget, borderColor: selected ? theme.color['text-primary'] : theme.color.divider, borderWidth: selected ? 2 : 1 },
      ]}
    >
      <Text style={styles.choiceText}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  group: { gap: 6 },
  label: { fontWeight: '600' },
  choice: { paddingVertical: 8, paddingHorizontal: 12, borderRadius: 8, justifyContent: 'center' },
  choiceText: { fontSize: 15 },
});
