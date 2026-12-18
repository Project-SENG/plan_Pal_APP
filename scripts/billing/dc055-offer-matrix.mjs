import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const configPath = path.join(root, 'config/store-offer-plan.v1.json');
export const outputPath = path.join(root, 'docs/evidence/dc055/offer-matrix.csv');

function assert(condition, message) {
  if (!condition) throw new Error(`DC-055 offer plan invalid: ${message}`);
}

/** Validates the proposed plan and returns the offer matrix as CSV text. It never writes a file. */
export function buildOfferMatrix(plan) {
  assert(plan.schemaVersion === 1, 'unsupported schema version');
  assert(plan.status === 'proposed_not_store_configured', 'status must remain proposed until stores are proven');
  assert(plan.territories.length === 0, 'owner-approved territory set must be explicit before offers can be configured');
  assert(plan.offerMappings.length === 0, 'store mappings must not be fabricated');
  assert(plan.subscriptionProducts.length === 4, 'expected Pro and Pro Plus, monthly and annual');
  assert(plan.subscriptionProducts.every(p => ['P1M', 'P1Y'].includes(p.billingPeriod) && Number.isInteger(p.referencePriceMinor)), 'products require a monthly or annual reference price');
  const priceOf = key => plan.subscriptionProducts.find(p => p.productKey === key)?.referencePriceMinor;
  assert(priceOf('pro_monthly') === 1499 && priceOf('pro_annual') === 13999, 'Pro must be $14.99 monthly and $139.99 annual');
  assert(priceOf('pro_plus_monthly') === 2999 && priceOf('pro_plus_annual') === 27999, 'Pro Plus must be $29.99 monthly and $279.99 annual');
  assert(plan.subscriptionProducts.every(p => p.appleProductId === null && p.googleSubscriptionId === null), 'real store IDs must be owner-supplied');
  assert(JSON.stringify(plan.referralPolicy.discountPercentByTier) === JSON.stringify([10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30]), 'all eleven approved discount tiers must be present');
  assert(plan.subscriberStates.length === 4, 'new, active, grace/retry, and expired states must be represented');
  assert(plan.platforms.apple.mechanism === 'subscription_offer_code', 'Apple must use a configured offer-code flow');
  assert(plan.platforms.google_play.mechanism.includes('developer_determined'), 'Google existing-subscriber eligibility must be explicit');

  // The referral rule is not applied to annual plans, so only the products it names get matrix rows.
  const referralProducts = plan.subscriptionProducts.filter(p => plan.referralPolicy.subscriptionProducts.includes(p.productKey));
  const csv = ['platform,product_key,territory,friend_count,discount_percent,subscriber_state,eligibility_mapping,store_product_id,offer_id,status'];
  for (const platform of ['apple', 'google_play']) {
    for (const product of referralProducts) {
      for (const friendCount of [0, ...plan.referralPolicy.eligibleFriendCounts]) {
        const discount = friendCount === 0 ? 0 : plan.referralPolicy.discountPercentByTier[friendCount - 1];
        for (const state of plan.subscriberStates) {
          const eligibility = state[platform === 'apple' ? 'appleEligibility' : 'googleEligibility'];
          const noOffer = friendCount === 0;
          const cells = [platform, product.productKey, 'OWNER_TERRITORIES_NOT_SET', friendCount, discount, state.key,
            eligibility, '', '', noOffer ? 'CONTROL_STANDARD_PRICE_NOT_A_REFERRAL_OFFER' : 'BLOCKED_NO_SANDBOX_EVIDENCE'];
          csv.push(cells.map(x => `"${String(x).replaceAll('"', '""')}"`).join(','));
        }
      }
    }
  }
  assert(csv.length - 1 === 192, 'matrix must cover 2 platforms × 2 monthly products × 12 tiers × 4 states');
  return `${csv.join('\n')}\n`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const text = buildOfferMatrix(JSON.parse(fs.readFileSync(configPath, 'utf8')));
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, text, 'utf8');
  process.stdout.write(`DC-055 proposed matrix validated: ${text.trim().split('\n').length - 1} rows; no store offer mappings asserted.\n`);
}
