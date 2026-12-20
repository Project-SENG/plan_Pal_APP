# DC-057 handoff: native paywall and subscription management

Owner A · Reviewer C · Base: `main` at `01a2b73`. Depends on DC-037 (screens, in `main`), DC-055 (offer plan, in `main`) and DC-056 (entitlement API, **PR #77, not merged**).

**Honest scope.** The paywall screen, onboarding choice, restore and manage entry points, and the client side of the entitlement API are built and tested with a fake store provider and a fake server. **No iOS or Android sandbox purchase was run**, no store purchase library is installed, and the server verification adapters for Apple and Google do not exist yet (DC-056). Without a registered provider the app says paid plans are not available in this build, and Free works normally.

## Acceptance

| Acceptance | State |
|---|---|
| Purchase and restore on iOS and Android sandbox | **NOT MET.** Flow tested against a test double on both jest platforms. Sandbox checklist in `docs/runbooks/subscriptions.md`. |
| No misleading price | **MET in code and tests.** Only store text is shown; reference prices never appear; a saving is shown only when two real prices are comparable. |
| Existing subscriber not prompted to buy twice | **MET in tests** (subscriber, billing issue, pending: no buy button; a second tap during a purchase is ignored). |
| Downgrade preserves data | **MET by design, stated on screen.** The app removes nothing; server-side behaviour is DC-056's. Not run against a real expiry. |
| Free continuation on onboarding | **MET** (welcome screen, Free first, shown once per account). |
| Localized Pro/Pro Plus prices and paid AI/voice benefits, no paywall for ordinary tasks | **MET in the screens**; prices are localized only once a real provider exists. The tiers have the same features (DC-056), so the Pro Plus card says what it adds (`PLAN_PAL_PRO_PLUS_LIMITS`), and Pro Plus is not offered until that is set. |
| Cross-platform entitlement awareness | **MET in tests** (entitlement from the other store: no buy button, manage notice). |
| No private keys in handoff | Yes. |

## Files

- `apps/mobile/src/features/subscription/`: `model.ts` (rules), `config.ts` (store settings of the build), `api.ts` (DC-056 calls), `purchases.ts` (store boundary), `useSubscription.ts`, `PlanView.tsx`, `PlansPreview.tsx`, `SubscriptionScreen.tsx`, `planChoice.ts`
- `apps/mobile/app/subscription.tsx`, `app/welcome.tsx`, `app/_layout.tsx` (first-run redirect), `app/settings.tsx` (entry), `app.config.ts` (`PLAN_PAL_STORE_PRODUCTS`, `PLAN_PAL_PRO_PLUS_LIMITS`)
- `apps/mobile/jest.setup.ts`, `jest.config.js` (existing screen tests start from an account that already saw the choice)
- Tests: `src/features/subscription/__tests__/model.test.ts`, `src/__tests__/subscription-screens.test.tsx`
- `docs/runbooks/subscriptions.md`

## Commands run

`cd apps/mobile`: `npx tsc --noEmit` clean; `npx jest`: 60 suites, 503 passed, 3 skipped (both platform presets), after the review fixes. Root: `npm run lint`, `npm run build`, `npm run typecheck`, `npm run security:scan`, `npm test`, see the PR.

## Review fixes (reviewer C)

- Pro Plus states what it adds, or is not offered (`PLAN_PAL_PRO_PLUS_LIMITS`); a product can be bought only from a plan on screen.
- A purchase is finished (`finishTransaction` / acknowledge) only after the server granted access.
- `PurchaseProvider.onPurchaseUpdate`: a purchase completed later is verified and finished the same way.
- The plan choice redirect starts only from the start screen, and Android Back on it means "Continue with Free".
- Not changed: people who used the app before this release see the plan choice once after updating (product decision for the owner).

## Open questions

1. Which purchase library (needs a development build and an SDK inventory review).
2. DC-056 returns `account_binding_token` from `GET /entitlements`; the library must pass it as `appAccountToken` / `obfuscatedExternalAccountId`. Confirm the library supports both.
3. Offer preview and the referral discount (DC-055, DC-059) are not shown: no offers are configured in the stores yet. The screen shows an offer line only if the store returns one.
4. Annual plans: product ids and prices are owner-created; the screen handles a missing annual product.
