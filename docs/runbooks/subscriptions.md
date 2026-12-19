# Subscriptions: operator guide (DC-057)

This guide is for the owner and the engineers who connect the paywall to the app stores. **No store purchase has been run.** The screens, rules and server calls are built and tested with a test double; the real StoreKit and Play Billing library, sandbox accounts and store products are still owner work.

## What a person sees

| Where | What |
|---|---|
| First launch after sign-in | "Welcome to Plan Pal": **Continue with Free** is the first button. Below it, Pro and Pro Plus benefits and localized prices, shown only when the store returned them. Shown once per account on a device. |
| Settings, "Plan and subscription" | Current plan, plan cards with monthly and yearly store prices, renewal terms, Restore purchases, and Manage in App Store or Google Play. |
| Free | Tasks, sync and automatic planning never check a subscription and never show a paywall. |

Prices come only from the store. The app never shows the USD reference prices of DC-055. A "pay yearly and save N%" line appears only when the store gave both prices as numbers in the same currency. If the store returns no product, there is no plan card and no buy button.

## Purchase flow

1. The app reads `GET /api/v1/entitlements` (DC-056) and gets the account's `account_binding_token`.
2. The person picks a plan. The app asks the store to buy it and **must pass the binding token to the store** (Apple `appAccountToken`, Google `obfuscatedExternalAccountId`). Without it the server refuses the purchase.
3. The app sends only the store proof to `POST /api/v1/entitlements/verify`. It sends no plan, tier or price. The server verifies the proof with the store and decides the plan.
4. Only after the server answers, the app tells the store the purchase is finished.
5. If the server is unreachable, the app says the purchase is safe and to use **Restore purchases** later. It never shows "active" without the server saying so.

An account that already has paid access, a billing issue or a pending purchase is never shown a buy button. A subscription made in the other store shows where to manage it. Cancelling always happens in the store.

## Downgrade

When a subscription ends or is refunded, the account reads as Free. Nothing is deleted. The screen says so. This is enforced by the server (DC-056 never touches tasks, plans or schedules), and the app has no code that removes data on a plan change.

## What the owner must do before this works for real

1. Choose and add a store purchase library (for example expo-iap or react-native-iap). It needs an EAS development build. Write a `PurchaseProvider` (`apps/mobile/src/features/subscription/purchases.ts`) and register it at app start with `registerPurchaseProvider`. It must implement `onPurchaseUpdate` (purchases the store completes later, such as a pending purchase a parent approves) and must not finish a transaction itself: the app calls `finish` only after the server granted access, so a purchase the server could not accept stays refundable (Google refunds unacknowledged purchases after 3 days). Review the library for the privacy manifest and SDK inventory (`docs/architecture/sdk-privacy-inventory.md`) first.
2. Create the subscription products in App Store Connect and Google Play (DC-055 lists the proposed ones). Set the ids in the EAS environment: `PLAN_PAL_STORE_PRODUCTS=pro_monthly=<id>,pro_annual=<id>,pro_plus_monthly=<id>,pro_plus_annual=<id>`. On the server set `STORE_PRODUCTS` and `ENTITLEMENTS_ENABLED=true`.
   Pro and Pro Plus unlock the same features and differ only in their limits (DC-056). **Pro Plus is offered only when** `PLAN_PAL_PRO_PLUS_LIMITS` is set to one plain sentence that says what the higher price buys, for example `500 AI requests and 120 voice minutes a month` (3 to 160 characters). The numbers must match the server's real quota configuration (DC-048). Without it, only Pro is shown.
3. Build the real Apple and Google verification adapters for DC-056 (they need store credentials).
4. Create sandbox testers and run the checks below on a real iPhone and Android phone.

## Sandbox checks to run (not yet run)

| # | Check | Pass when |
|---|---|---|
| 1 | Buy Pro monthly on iOS sandbox | Server shows tier `pro`; paid features turn on; the Free screens are unchanged |
| 2 | Same on Android licence tester | Same |
| 3 | Reinstall, then Restore purchases | Plan returns on the same account |
| 4 | Sign in on a second device | Plan shows without buying again |
| 5 | Open the screen as a subscriber | No buy buttons; Manage opens the store |
| 6 | Buy on iOS, open on Android | Notice says to manage it in the App Store |
| 7 | Let the sandbox subscription expire | Account reads Free; tasks and schedule unchanged |
| 8 | Cancel the purchase sheet | Nothing changes, no error |
| 9 | Server down during verify | Message tells the person to restore later; no "active" state |
| 10 | Prices in two store regions | Each shows its own localized price |
| 11 | Leave a purchase pending (Ask to Buy / Play pending payment), then approve it | Plan turns on without Restore; the transaction is finished only after that |
| 12 | Server answers Free to a purchase (e.g. bound to another account) | "Could not verify" message; the transaction is not finished |
| 13 | Android Back on the plan choice at first launch | Goes to Today; the choice is not shown again |

Record device, OS, build number, region and result for each. Do not put keys, tokens or receipts in the record.
