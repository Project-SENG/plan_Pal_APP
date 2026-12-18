# DC-055 — Store-offer feasibility and monetization configuration

## Outcome: PARTIAL; store redemption is not certified

The repository's Jira snapshot has no DC-055 issue. This work follows the supplied Execution Blueprint's DC-055/Sec. 19 and current product contract in Sec. 21. The dependencies DC-042 and DC-048 are merged in `main`; the real blocker is owner store access. No App Store Connect or Play Console credentials, product identifiers, approved territory list, or sandbox builds are available. Therefore no products were configured and no sandbox purchase was run; every actual redemption remains **UNVERIFIED**. This record does not approve proposed campaign details or assert that any offer can currently be redeemed.

## Versioned proposal and generated matrix

- Proposal: [`config/store-offer-plan.v1.json`](../../../config/store-offer-plan.v1.json), version `2026-12-dc055-proposal-1`.
- Generator/structural validation: [`scripts/billing/dc055-offer-matrix.mjs`](../../../scripts/billing/dc055-offer-matrix.mjs).
- Generated matrix: [`offer-matrix.csv`](offer-matrix.csv), 192 rows: 2 platforms × 2 monthly products × 12 tiers (standard-price control plus 11 referral tiers) × 4 subscriber states.

The proposal records the approved blueprint reference prices: Pro USD 14.99/month and 139.99/year, Pro Plus USD 29.99/month and 279.99/year. The annual products are in the configuration; the referral discount is not applied to them, so the matrix has monthly products only. Actual store product IDs, territories, localized base prices and supported offer price points remain unset. The approved referral formula is represented as 10%, then +2 percentage points per additional qualified friend, capped at 30% (11 tiers); offer duration is one billing period. Annual-plan compatibility, campaign cap, qualification event details, expiry, recipient, and stacking decisions remain pending the owner where Sec. 21 marks them proposed. No offer is public by default.

Every referral row in the CSV says `BLOCKED_NO_SANDBOX_EVIDENCE`; every zero-referral row is a standard-price control, not an offer. This makes the matrix complete as a test plan while clearly distinguishing it from store verification evidence.

## Platform feasibility from current official documentation

| Platform | Candidate path | Documented facts affecting feasibility | Status here |
|---|---|---|---|
| Apple | Subscription offer codes for referral redemption | Offer codes support new, existing and expired subscriber eligibility and territory-specific prices; the documented cap is one million redemptions per app per quarter. The separate limit of 10 active promotional offers per subscription applies to promotional offers; the proposal does not rely on promotional offers for the 11 referral tiers. | Candidate, not sandbox-tested. Configure one tier/product/territory at a time in App Store Connect; confirm code campaign counts, StoreKit redemption and price points with the actual account. |
| Google Play | Subscription offers, with new-customer or developer-determined eligibility | Console supports new-customer, upgrade and developer-determined eligibility; the developer-determined criteria are enforced by the app. Google documents up to 50 active offers and 250 combined base plans/offers per subscription, and territory availability/pricing follows configured base plans. Eleven offers per monthly product fit the numeric active-offer limit in principle. | Candidate, not sandbox-tested. Verify exact offers, states, price phases, regional price points and account eligibility through Play Billing test purchases. |

Apple [offer-code setup](https://developer.apple.com/help/app-store-connect/manage-subscriptions/set-up-subscription-offer-codes/) documents eligibility for new, existing and expired subscribers, regional pricing, and redemption limits. Apple [promotional offers](https://developer.apple.com/help/app-store-connect/manage-subscriptions/set-up-promotional-offers-for-auto-renewable-subscriptions/) are distinct and have up to 10 active offers per subscription. Google [subscription offers](https://support.google.com/googleplay/android-developer/answer/12154973) documents eligibility controls and offer limits. These platform facts narrow the plan; they are not proof of the Plan Pal products, price points, or purchase paths.

The platform eligibility strings in the configuration (for example `offer_code_expired_subscriber`) are unverified candidate names. Do not promise that a referral reward is applied automatically to the next renewal until the store sandbox shows it: Apple offer codes need the user to redeem them, which matters for the referrer reward.

## Price calculation and display rule

For each store-returned localized base price, calculate the target one-period charge as `base price × (1 − tier percentage)`, then match it to a price point the store actually offers for that territory and product. Preserve the exact returned store price, currency, period and renewal price. Compute and disclose the effective savings from that actual price if it differs from the requested tier. Do not promise a percentage before the mapping is configured and sandbox-verified; do not hard-code a currency conversion or use the USD reference prices as localized prices.

## Sandbox verification plan

After DC-042 product identities and store test accounts exist, and the owner confirms the proposed policy fields:

1. Select and record the approved storefront territories and the matching Pro/Pro Plus monthly products; capture current store-returned base prices and product metadata.
2. Configure all 11 referral tiers on each monthly product using the candidate platform mechanisms. Keep campaigns inactive until all matrix cells have evidence. Record each store offer/code identifier, territory, eligibility, price phase, effective discount, duration, renewal terms and configuration version. Never place private keys or generated redemption codes in the repository.
3. For each platform, product, tier and subscriber state (new/free, active, grace/billing-retry, expired), exercise a sandbox purchase with store test accounts. Verify in the store transaction that one period uses the offer price and following renewal uses the standard product price. Verify ineligible and unqualified accounts cannot redeem it.
4. Test unavailable price points, wrong-territory codes, already-redeemed codes, offer expiry, restore, cancelled/pending purchase and store rejection. Record expected exact incompatibility when the store cannot represent a tier; ask the owner to change the campaign before any advertised price is changed.
5. Attach redacted transaction evidence and store console exports to the matrix; map every row to `PASS`, `INCOMPATIBLE` (with exact reason and owner decision), or `NOT RUN`. Activate no campaign with a `NOT RUN` cell.

## Run the local plan check

```powershell
node scripts/billing/dc055-offer-matrix.mjs
npx vitest run tests/foundation/store-offer-plan.test.ts
```

This validates the versioned proposal and regenerates its planned matrix. It does not connect to either store and does not claim sandbox test coverage.
