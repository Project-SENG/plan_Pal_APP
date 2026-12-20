import { useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { BodyText, Button, MetaText, Notice, Page, SectionTitle, Surface, TextField } from '../../components/ui';
import { useTheme } from '../../theme/useTheme';
import type { Platform } from '../subscription/model';
import { COPY } from './copy';
import {
  applyPurchase,
  attemptAiRequest,
  buildBalances,
  formatAmount,
  packsForDevice,
  purchaseRequest,
  showAds,
  topUpAccess,
  type AiAttempt,
  type Pack,
  type PurchaseOutcome,
  type Unit,
  type UsageSnapshot,
} from './model';

export type UsageScreenProps = {
  snapshot: UsageSnapshot;
  packs: readonly Pack[];
  /** The store this device buys from; null on a device with no store. */
  device: Platform | null;
  locale: string;
  /** Starts a store purchase and reports its result. Omit where purchases are not connected. */
  buyPack?: (packId: string) => Promise<PurchaseOutcome>;
};

const unitTitle = (unit: Unit) => (unit === 'ai_job' ? COPY.aiRequests : COPY.voiceTime);

/** DC-068: balances, reset dates, daily caps, an AI request that keeps its draft, and one-time credit packs. */
export function UsageScreen({ snapshot, packs, device, locale, buyPack }: UsageScreenProps) {
  const [wallet, setWallet] = useState(snapshot.wallet);
  const [draft, setDraft] = useState('');
  const [unit, setUnit] = useState<Unit>('ai_job');
  const [aiAttempt, setAiAttempt] = useState<AiAttempt | null>(null);
  const [packId, setPackId] = useState<string | null>(null);
  const [purchasing, setPurchasing] = useState(false);
  const [purchaseNotice, setPurchaseNotice] = useState<string | null>(null);

  const current = useMemo<UsageSnapshot>(() => ({ ...snapshot, wallet }), [snapshot, wallet]);
  const access = topUpAccess({ device, purchasePending: purchasing });
  const devicePacks = packsForDevice(packs, device);
  const balances = buildBalances(current, locale);

  function handleSend() {
    const attempt = attemptAiRequest(draft, unit, current, access);
    setAiAttempt(attempt);
    // A blocked or empty request keeps the draft exactly as typed; only a sent request clears it.
    if (attempt.status === 'sent') setDraft(attempt.draft);
  }

  async function handleBuy() {
    const pack = purchaseRequest(devicePacks, packId, true, access);
    if (!pack || !buyPack) return;
    setPurchasing(true);
    setPurchaseNotice(COPY.purchasing);
    try {
      const result = applyPurchase(wallet, pack, await buyPack(pack.id));
      setWallet(result.wallet);
      setPurchaseNotice(result.message);
    } catch {
      setPurchaseNotice(COPY.outcome.failed);
    } finally {
      setPurchasing(false);
    }
  }

  const selectedPack = devicePacks.find((pack) => pack.id === packId) ?? null;
  const canBuy = access.open && buyPack !== undefined && selectedPack !== null && !purchasing;

  return (
    <Page testID="screen-usage">
      <SectionTitle>{COPY.title}</SectionTitle>

      {current.tier === 'free' ? <MetaText>{COPY.noAllowance}</MetaText> : null}
      {balances.map((balance) => (
        <Surface key={balance.unit}>
          <BodyText>{balance.title}</BodyText>
          <MetaText>{balance.usedText}</MetaText>
          <ProgressBar percent={balance.percentUsed} label={`${balance.title}: ${balance.usedText}`} />
          <MetaText>{balance.remainingText}</MetaText>
          {balance.dailyText ? <MetaText>{balance.dailyText}</MetaText> : null}
          <MetaText>{balance.resetText}</MetaText>
        </Surface>
      ))}
      <MetaText>
        {COPY.purchasedCredits(formatAmount('ai_job', wallet.ai_job, locale), formatAmount('audio_second', wallet.audio_second, locale))}
      </MetaText>
      <MetaText>{showAds(current) ? COPY.adsOn : COPY.adsOff}</MetaText>

      <Surface>
        <SectionTitle>{COPY.send}</SectionTitle>
        <Text style={styles.label}>{COPY.unitChoice}</Text>
        <View style={styles.row}>
          <Choice label={COPY.aiRequests} selected={unit === 'ai_job'} onPress={() => setUnit('ai_job')} />
          <Choice label={COPY.voiceTime} selected={unit === 'audio_second'} onPress={() => setUnit('audio_second')} />
        </View>
        <TextField label={COPY.draftLabel} nativeID="usage-draft" value={draft} onChangeText={setDraft} />
        <MetaText>{COPY.draftHint}</MetaText>
        <Button label={COPY.send} onPress={handleSend} />
        {aiAttempt ? <Notice tone="info">{aiAttempt.message}</Notice> : null}
        {aiAttempt?.status === 'blocked' && aiAttempt.canTopUp ? <MetaText>{COPY.topUpBelow}</MetaText> : null}
        {aiAttempt?.status === 'blocked' && aiAttempt.canContinueManually ? (
          <Button
            label={COPY.continueManually}
            kind="secondary"
            onPress={() => setAiAttempt({ status: 'blocked', draft, message: COPY.continueManuallyNote, canTopUp: access.open, canContinueManually: true })}
          />
        ) : null}
      </Surface>

      <Surface>
        <SectionTitle>{COPY.buyTitle}</SectionTitle>
        <MetaText>{COPY.buyOneTime}</MetaText>
        {buyPack === undefined ? <MetaText>{COPY.notAvailable}</MetaText> : null}
        {buyPack !== undefined && !access.open ? <Notice tone="info">{accessMessage(access.reason)}</Notice> : null}
        {buyPack !== undefined && access.open
          ? (['ai_job', 'audio_second'] as const).map((packUnit) => {
              const unitPacks = devicePacks.filter((pack) => pack.unit === packUnit);
              if (unitPacks.length === 0) return null;
              return (
                <View key={packUnit} style={styles.group}>
                  <Text style={styles.label}>{unitTitle(packUnit)}</Text>
                  <View style={styles.row}>
                    {unitPacks.map((pack) => {
                      const price = pack.priceText ?? COPY.priceFromStore;
                      return (
                        <Choice
                          key={pack.id}
                          label={`${formatAmount(pack.unit, pack.amount, locale)} · ${price}`}
                          selected={packId === pack.id}
                          onPress={() => setPackId(pack.id)}
                        />
                      );
                    })}
                  </View>
                </View>
              );
            })
          : null}
        {buyPack !== undefined && access.open ? (
          <>
            {selectedPack === null ? <MetaText>{COPY.chooseAPack}</MetaText> : null}
            <Button label={COPY.buySelected} onPress={() => void handleBuy()} disabled={!canBuy} accessibilityHint={COPY.buyOneTime} />
          </>
        ) : null}
        {purchaseNotice ? <Notice tone="info">{purchaseNotice}</Notice> : null}
      </Surface>
    </Page>
  );
}

function accessMessage(reason: 'no_store' | 'purchase_pending'): string {
  return reason === 'no_store' ? COPY.noStore : COPY.purchasePending;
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
        { borderColor: selected ? theme.color['text-primary'] : theme.color.divider, borderWidth: selected ? 2 : 1 },
      ]}
    >
      <Text style={styles.choiceText}>{label}</Text>
    </Pressable>
  );
}

function ProgressBar({ percent, label }: { percent: number; label: string }) {
  const theme = useTheme();
  return (
    <View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={label}
      accessibilityValue={{ min: 0, max: 100, now: percent }}
      style={[styles.track, { backgroundColor: theme.color.divider }]}
    >
      <View style={{ width: `${percent}%`, height: '100%', backgroundColor: theme.color['text-secondary'] }} />
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  group: { gap: 6 },
  label: { fontWeight: '600' },
  choice: { paddingVertical: 8, paddingHorizontal: 12, borderRadius: 8 },
  choiceText: { fontSize: 15 },
  track: { height: 8, borderRadius: 4, overflow: 'hidden' },
});
