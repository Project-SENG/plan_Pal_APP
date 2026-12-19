import { Linking } from 'react-native';

import { BodyText, Button, MetaText, Notice, SectionTitle, Surface } from '../../components/ui';
import {
  BENEFITS, canBuy, DATA_KEPT, FREE_CORE, MANAGE_URL, otherStoreNotice, renewalTerms, screenKind, storeLabel,
  type Entitlement, type Platform, type Plan, type ProductKey,
} from './model';

/** What a plan card shows for one billing period. Prices are the store's own text. */
function PeriodRow({ label, productKey, plan, platform, disabled, onBuy }: {
  label: string; productKey: ProductKey; plan: Plan; platform: Platform | null; disabled: boolean; onBuy: (key: ProductKey) => void;
}) {
  const product = productKey.endsWith('annual') ? plan.year : plan.month;
  if (!product) return null;
  return (
    <>
      <BodyText>{`${label}: ${product.priceText}`}</BodyText>
      {product.offerText ? <MetaText>{product.offerText}</MetaText> : null}
      <MetaText>{renewalTerms(productKey.endsWith('annual') ? 'year' : 'month', platform)}</MetaText>
      <Button label={`Choose ${plan.name} ${label.toLowerCase()}`} disabled={disabled} onPress={() => onBuy(productKey)} />
    </>
  );
}

/** The plans, benefits and purchase buttons. Shown only to an account that has no paid access and no purchase in progress. */
export function PlanCards({ plans, platform, busy, onBuy }: { plans: readonly Plan[]; platform: Platform | null; busy: boolean; onBuy: (key: ProductKey) => void }) {
  return (
    <>
      {plans.map((plan) => (
        <Surface key={plan.tier}>
          <SectionTitle>{plan.name}</SectionTitle>
          {plan.difference ? <BodyText>{plan.difference}</BodyText> : null}
          <BodyText>{BENEFITS.ai}</BodyText>
          <BodyText>{BENEFITS.voice}</BodyText>
          <BodyText>{BENEFITS.ad_free}</BodyText>
          <PeriodRow label="Monthly" productKey={plan.tier === 'pro' ? 'pro_monthly' : 'pro_plus_monthly'} plan={plan} platform={platform} disabled={busy} onBuy={onBuy} />
          <PeriodRow label="Yearly" productKey={plan.tier === 'pro' ? 'pro_annual' : 'pro_plus_annual'} plan={plan} platform={platform} disabled={busy} onBuy={onBuy} />
          {plan.yearlySavingPercent !== null ? <MetaText>{`Paying yearly costs about ${plan.yearlySavingPercent}% less than twelve monthly payments.`}</MetaText> : null}
        </Surface>
      ))}
    </>
  );
}

function formatDate(iso: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString();
}

/** Current standing of the account, as one short card. */
export function StandingCard({ entitlement, device }: { entitlement: Entitlement; device: Platform | null }) {
  const kind = screenKind(entitlement);
  const tier = entitlement.tier === 'pro_plus' ? 'Pro Plus' : 'Pro';
  const until = formatDate(entitlement.access_until);
  const other = otherStoreNotice(entitlement, device);
  const manageStore = entitlement.store ?? device;
  return (
    <Surface>
      <SectionTitle>Your plan</SectionTitle>
      {kind === 'free' ? <BodyText>You are on Free.</BodyText> : null}
      {kind === 'subscribed' ? (
        <BodyText>
          {entitlement.auto_renew
            ? `You have ${tier}${until ? `, renewing on ${until}` : ''}.`
            : `You have ${tier}${until ? ` until ${until}` : ''}. It will not renew.`}
        </BodyText>
      ) : null}
      {kind === 'billing_issue' ? <Notice tone="info">{`Your last payment did not go through. ${tier} stays on${until ? ` until ${until}` : ' for a short time'}. Update your payment method in ${storeLabel(manageStore)}.`}</Notice> : null}
      {kind === 'pending' ? <Notice tone="info">Your purchase is waiting for the store. Paid features turn on when it is approved. You are not charged twice.</Notice> : null}
      {kind === 'ended' ? <BodyText>Your subscription has ended. You are on Free.</BodyText> : null}
      {other ? <MetaText>{other}</MetaText> : null}
      <MetaText>{FREE_CORE}</MetaText>
      <MetaText>{DATA_KEPT}</MetaText>
      {entitlement.deletion_notice ? <MetaText>{entitlement.deletion_notice}</MetaText> : null}
      {(kind === 'subscribed' || kind === 'billing_issue') && manageStore ? (
        <Button label={`Manage in ${storeLabel(manageStore)}`} kind="secondary" onPress={() => void Linking.openURL(MANAGE_URL[manageStore])} />
      ) : null}
    </Surface>
  );
}

export { canBuy };
