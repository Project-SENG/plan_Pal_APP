# Verified top-up wallet (DC-067)

A purchased pack of AI jobs or audio seconds is granted once, spent in a fixed order, and removed again if the store refunds it.
It builds on the DC-058 wallet (`usage_wallets`, `plan_usage_ledger`) and the DC-065 budget ledger. Migration `020`.

## Turn it on

1. `ENTITLEMENTS_ENABLED=true` and the DC-056 settings (`STORE_PRODUCTS`, account binding) are already in place.
2. Set `STORE_TOPUPS` to the packs the owner approved: `apple:<product id>=ai_job:50,google:<product id>=audio_second:600`.
   Units are `ai_job` or `audio_second`, 1 to 100000 per pack. **No pack is built in** (pack sizes and prices are an owner decision, DC-055).
   A product that is not listed grants nothing. A bad entry stops startup and the error names only the variable.
3. Schedule `npm run jobs:wallet:reconcile` (for example hourly). It asks each store adapter for refunds since the last run and applies them.
4. Real Apple and Google adapters and credentials are not delivered (needs the owner's store access). `STORE_TEST_ADAPTER_SECRET` enables the signed TEST double under the same local/test-only guard as DC-056.

## What the API does

* `POST /api/v1/wallet/purchases` takes only the store proof (`platform`, `token`). Units come from the catalog, never from the client.
  Outcomes: `granted`, `duplicate` (same purchase again, nothing added), `pending` (nothing granted yet), `refunded` (nothing granted).
* `GET /api/v1/wallet` returns balances per unit and the last 50 ledger entries (`grant`, `debit`, `revoke`; amounts and times, no store ids).
* The store webhook `POST /webhooks/store/:platform` tries the top-up refund first and passes anything else to the DC-056 subscription handler.
* A purchase is bound to the account whose binding token came with it. The same purchase from another account is refused (422); a purchase is never moved.
* Only SHA-256 digests of the purchase are stored. No receipt, token or store order id is kept.

## Spend order (explicit)

1. The plan allowance of the period, first.
2. Then bought units: the wallet that expires soonest, a wallet with no expiry after that, oldest purchase first.
3. One reservation comes whole from one wallet (a 1-unit AI job always fits; a larger request is refused if no single wallet holds it).
4. Background work never spends bought units. An expired or refunded wallet buys nothing.
5. The DC-065 ceilings run before the wallet is touched: a refused call takes no unit, and daily money/request ceilings still apply to wallet spending.

## Store lifecycle (consume / finish)

* Google: the server consumes the purchase after the grant. If that call fails the grant stands and the answer says `retrying`; the app resends the proof and the consume is retried (the purchase is not marked finished until the store confirms).
* Apple: finishing the transaction happens on the device (`on_device`). The app finishes it after a `granted` or `duplicate` answer.
* The proof reference is never stored, so a retry happens when the app resends the proof.

## Refunds

* Notification or reconcile: the units still unused are removed (`revoked`), units already used are kept. A refund repeated, or a second event for the same purchase, changes nothing.
* A refund that arrived before the purchase was bound is remembered (`wallet_refund_notices`) and applied when the purchase arrives (outcome `refunded`).
* Event ids and notices are deleted after 180 days by the reconcile job.

## Known limits

* No real Apple/Google adapter yet; only the signed test double is proven.
* Wallet units expire only if the grant carries an expiry; the top-up catalog sets none (owner decision).
* A unit released after a refund is not given back to the revoked purchase.
* Reservations are not split across wallets.
