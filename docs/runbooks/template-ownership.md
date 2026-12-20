# Paid template-pack ownership (DC-073)

A paid pack of the DC-072 catalog is a **non-consumable** store product. A verified purchase unlocks it for the **account**, so every
device and every reinstall of that account sees it. Migration `021`. Builds on DC-056 (account binding, store adapters) and DC-072
(catalog and safe import).

## What the person is told (one text, one place)

The API sends this text with the pack list, every purchase result and every restore result, and with `GET /api/v1/templates`.
It lives in `apps/api/src/modules/template-packs/disclosure.ts` (`AI_ALLOWANCE_NOTICE`); a test fails if this page and the code differ.

> Template packs and the AI allowance are separate. Buying a pack gives no AI units, and an AI plan or bought AI units do not unlock paid packs.

## Turn it on

1. `ENTITLEMENTS_ENABLED=true` and the DC-056 settings are already in place (the account binding token comes from `GET /api/v1/entitlements`).
2. Set `STORE_TEMPLATE_PACKS` to the products the owner approved, one entry per platform product:
   `apple:<product id>=<pack id>,google:<product id>=<pack id>`. The pack id is the `id` of a **paid** pack in `config/templates`.
   **Nothing is built in**: product ids are the owner's decision (DC-055), and no pack in the shipped catalog is paid yet.
   A product that is not listed unlocks nothing. At startup a bad entry stops the server and the error names only the variable:
   wrong shape, a platform other than `apple`/`google`, a pack id that is not a UUID, a product listed twice, two products for one pack on one
   platform, a pack that is not in the catalog, or a pack that is free.
3. Schedule `npm run jobs:template-packs:reconcile` (for example every 30 minutes). It asks each store adapter for the refunds and
   revocations of the last 72 hours, applies the ones not seen yet and deletes event records older than 180 days.
4. **No real Apple or Google adapter exists.** Only the signed TEST double exists (`STORE_TEST_ADAPTER_SECRET`, allowed only when
   `PLANPAL_ENV` is `local` or `test`; staging and production refuse it). Until the owner supplies store credentials and sandbox accounts
   (DC-055) a purchase answers 503 `PROVIDER_UNAVAILABLE` and no pack can be bought. Reading the list always works.

## What the API does

| Route | Meaning |
|---|---|
| `GET /api/v1/template-packs` | The packs the account owns (`owned`) or lost to a refund (`revoked`). Read from the account's rows: the same on every device. |
| `POST /api/v1/template-packs/purchases` | One purchase proof (`platform`, `token`). Verified with the store, bound to the account, unlocked once. |
| `POST /api/v1/template-packs/restore` | Up to ten proofs the device's store account holds. Each is re-verified and bound like a purchase. A forged proof, or one bound to another account, is skipped. At least one must link, otherwise 422. |
| `POST /webhooks/store/:platform` | Store notifications. Order: top-up refund (DC-067), pack refund (DC-073), subscription event (DC-056). |
| `GET /api/v1/templates`, `POST /api/v1/template-imports` | A paid pack is `locked` unless the account owns it. A plan or bought AI units never unlock it. |

Purchase outcomes: `granted` (pack unlocked now), `duplicate` (same purchase again, or a second purchase of a pack already owned: nothing new),
`pending` (not paid yet, nothing stored), `refunded` (the store refunded it, nothing unlocked). `store_finish`: `done` (acknowledged by the server,
Google), `on_device` (the app finishes the transaction, Apple), `retrying` (the server could not reach the store; the unlock stands; the app resends the proof),
`not_needed`.

No route accepts a pack id, a product or a price from the client: the pack comes from `STORE_TEMPLATE_PACKS`.

## Rules (each proven in `tests/templates-ownership-db`)

* **Binding.** A purchase must carry this account's own binding token. A purchase bound to another account is refused (422), never moved, also on restore.
* **Once.** One purchase is one `template_pack_purchases` row (unique SHA-256 digest of `platform:transaction id`) and one `template_pack_ownership` row per (account, pack),
  however often the app or the store repeats the call, on any replica, also concurrently.
* **Forged or unverifiable.** A bad signature, a changed body, another key, an unknown product, a canceled purchase, a purchase dated in the future, no binding or somebody
  else's binding: 422 `VALIDATION_ERROR` in the shared error envelope, and no row is written. A store that cannot be reached: 503, nothing changes.
* **Refund / revocation.** The purchase is marked refunded. If no other granted purchase of the same pack backs it, the pack becomes `revoked`.
  **New imports of a revoked pack are refused** with 403 `TEMPLATE_PACK_NOT_OWNED`. **Tasks and import records that already exist are never deleted or changed**; a retry of an import that
  already happened (same idempotency key) still returns that same set. Free packs are not affected.
* **Duplicate or replayed notification.** The store event id is recorded once; a repeat, and a second event id for the same refund, change nothing.
* **Refund before bind.** A refund for an unknown purchase is remembered (`template_pack_refund_notices`); when the purchase is bound later it is recorded as refunded and unlocks nothing.
* **Bought again.** A new purchase of a revoked pack unlocks it again. A replay of the refunded purchase does not.
* **Two stores, one pack.** A second purchase of an owned pack (for example Apple and Google) is recorded and unlocks nothing new; the pack stays owned until **both** are refunded.
* **Lost notification.** A later proof the store reports as `refunded` revokes the pack; the reconcile job applies the store's refund report.
* **Deletion.** `template_pack_ownership` and `template_pack_purchases` are erased with the account (they are keyed by `owner_id` and cascade from `user_profiles`).
  `template_pack_events` and `template_pack_refund_notices` hold only a store event id, a SHA-256 of the purchase and times, no account id, and are dropped after 180 days.
* **No receipt is stored.** Only SHA-256 digests, product ids and times. A purchase reference and a proof are never kept.

## What an operator checks

* **Someone paid and the pack is locked.** Ask them to open the packs screen and use *Restore purchases* (it sends the store's proofs to `/template-packs/restore`).
  Check the account's rows: `SELECT pack_id, status, platform, revoked_at FROM template_pack_ownership WHERE owner_id = '<uuid>';` `status = 'revoked'` means a refund was applied.
  A restore that answers 422 means no proof linked: the purchase belongs to another account's binding token (the person bought while signed in to another Plan Pal account) or is not a configured product.
  **Do not move a purchase between accounts by hand**; the store's binding is the proof of who paid.
* **A refund did not revoke the pack.** Check that the store webhook reaches `/webhooks/store/<platform>` and that the reconcile job runs (`template_pack_reconcile` log event: `revoked`, `unreachable`).
  `template_pack_events.outcome` is `revoked`, `duplicate_refund` or `noticed` (the purchase was not bound yet).
* **Google purchases are acknowledged by the server.** Store_finish `retrying` means the acknowledge call failed; the app resends the proof and it is retried. Google refunds an unacknowledged purchase after three days.
* **Config.** Startup refuses a bad `STORE_TEMPLATE_PACKS` (names the variable only). To add a pack: publish it as a paid version in `config/templates`, then add its product ids to the variable and restart.
* **A double purchase** (the same pack bought on two stores) is a store-side matter: refund one of them in the store; the pack stays owned through the other.

## ASSUMED and TEST values (nothing here is a real store value)

* Every product id in the tests (`test.pack.a`, `test.pack.b`) and the two paid fixture packs (`paid-fixture-a`, `paid-fixture-b`) exist only in tests. The shipped catalog has no paid pack.
* The signing secret of the double (`test-only-signing-secret-for-dc073`) protects nothing.
* The shapes of Apple and Google proofs and notifications, the lookback of 72 hours, the 180-day event retention and the limit of ten proofs per restore are assumptions to confirm
  against the real adapters (the retention and the lookback mirror DC-067).
* The adapter contract (`PackAdapter`) says what a real adapter must answer; nothing proves Apple's or Google's real formats, certificates or sandbox.

## Known limits

* No real store adapter, so no real purchase has ever been verified end to end.
* The mobile and web apps have no purchase or restore screen for packs yet (the API and the locked state are in place; the web page shows paid packs as locked with the plain text above).
* Pack prices and product ids are owner decisions (DC-055). The first paid pack is a content decision (DC-072 catalog).
* Family sharing is not handled: a purchase belongs to the one account whose binding token it carries.
