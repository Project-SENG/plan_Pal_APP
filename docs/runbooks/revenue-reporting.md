# Revenue reporting (DC-063)

A monthly report on what Plan Pal actually collected, earned from ads, spent and gave away in referral discounts. It is an operator command, not a screen or an API: nobody can reach it from the app.

## Who can run it

Only staff listed in `REVENUE_OPERATORS` (comma-separated, for example `owner@example.com,finance@example.com`), and only with database access. Empty means nobody. Every import, every report and every refused attempt is written to `revenue_audit` (operator, action, counts or period, time; never amounts).

## Monthly routine

1. Download the store financial reports (App Store Connect, Play Console), the ad network report and the month's bills.
2. Convert each into the layout below. The importer refuses a file with an unknown or missing column, so a store's own export cannot be imported by mistake.
3. Import, in this order (a refund needs the purchase it refunds):

   ```
   npm run revenue -- import-store --operator you@example.com --file store-2026-11.csv
   npm run revenue -- import-ads   --operator you@example.com --file ads-2026-11.csv
   npm run revenue -- import-costs --operator you@example.com --file bills-2026-11.csv
   ```

4. Report: `npm run revenue -- report --operator you@example.com --from 2026-11 [--to 2026-12] [--currency USD] [--json]`.

A file is imported whole or not at all. Importing the same file again adds nothing. Fix the file and import again after a refusal.

## File layouts

Amounts are whole minor units (cents for USD, yen for JPY). Times are ISO 8601 with a zone.

**Store** (`import-store`): `platform,transaction_id,kind,refunds_transaction_id,subscription_id,product_key,offer,territory,currency,customer_price_minor,tax_minor,store_fee_minor,proceeds_minor,occurred_at,report_ref`

- `platform`: apple or google. `kind`: purchase, renewal or refund. `refunds_transaction_id`: only for a refund.
- `product_key`: pro_monthly, pro_annual, pro_plus_monthly or pro_plus_annual. `offer`: empty, or `referral` when the store applied a referral offer.
- `customer_price_minor`: what the customer paid, taxes included (positive for a refund too).
- `tax_minor`, `store_fee_minor`, `proceeds_minor`: leave empty when the report does not give them. When all three are given they must add up to the customer price.
- Transaction and subscription ids are stored only as SHA-256. The raw ids are never kept.

**Ads** (`import-ads`): `network,day,currency,impressions,clicks,estimated_minor,finalized_minor,report_ref`. `network`: admob or sponsored. Leave `finalized_minor` empty until the network finalizes the month. Importing a day again replaces it.

**Bills** (`import-costs`): `category,month,currency,amount_minor,source_ref[,note]`. `category`: infrastructure, store_program, ad_operations or other. `month`: YYYY-MM. AI provider cost is refused here because it already comes from metered usage (DC-048).

## How to read the report

- **Gross and net are separate.** Gross is what customers paid. Proceeds is what the store pays out after tax, fees and refunds.
- **Nothing is estimated.** A store fee, a tax or proceeds that a report did not give shows as `unknown`, and so does any contribution or scenario that needs it.
- **Currencies are never added together** and no exchange rate is used. AI cost is metered in USD and is only subtracted in the USD row.
- **Ads**: only finalized earnings count as revenue; estimates are shown for reference.
- **AI cost** uses the DC-048 price book. While its version starts with `assumed`, the report says AI cost is ASSUMED, not an invoice.
- **Referral discounts** are the consumed DC-060 redemptions in the period (regular price minus offer price).
- **Active accounts**: changed a task or used a metered feature in the period. Paid means an active or grace subscription now.
- **Scenarios** (one currency, the largest by default): actual, 1% conversion, zero ads, every paid month at the 30% referral cap, and all three together. They use the month's measured per-account figures. A missing input makes the scenario `unknown` and names the input.

## What the report never does

It changes no quota, plan, entitlement or referral. A test fails if any API code outside the revenue module reads the revenue tables, or if the revenue module writes anywhere but its own tables.
