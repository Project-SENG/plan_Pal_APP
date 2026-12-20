# DC-068 handoff: usage dashboard and top-up purchase (UI portion)

Status: native (iOS and Android) UI and server contracts. The web screen is not built and needs an owner answer. Draft PR, not approved, not merged. DC-067 / PR #93 is merged into this branch, so the wallet and packs routes are on main.

## What is built

- `app/usage.tsx` route ("Usage and credits"), linked from Settings and registered in the signed-in stack. Passes the entitlement's `billing_period` for renewal wording and opens `/task/new` from the out-of-credits action.
- `src/features/usage/api.ts`: `GET /api/v1/wallet`, `POST /api/v1/wallet/purchases` (PR #93 / DC-067), `GET /api/v1/wallet/packs` (catalogue from `STORE_TOPUPS`), and `GET /api/v1/usage` (plan allowance from `PlanMeter.summary()`). Responses are validated; a mismatch throws.
- `src/features/usage/model.ts`: pure rules. Wallet, usage, and pack parsing, amount and quantity formatting, top-up access, outcome messages.
- `src/features/usage/UsageScreen.tsx`: plan usage per unit (AI and voice shown separately) with renewal date; wallet balances and history; loading, error with retry, and signed-out states; pack selection loaded from the server; restore-on-open that resends unfinished store proofs; out-of-credits "Add a task yourself" action.
- `src/features/usage/copy.ts`: English copy. Amounts use `Intl`.
- Backend (DC-068 additions): `packages/contracts` `Usage`, `TopUpPack`, `TopUpPackPage`, operations `getUsage` and `listTopUpPacks`; `apps/api/src/modules/usage/route.ts`; `apps/api/src/modules/wallet/route.ts` packs route.
- Tests: `src/features/usage/__tests__/model.test.ts`, `src/features/usage/__tests__/UsageScreen.test.tsx`, `src/__tests__/command-screen.test.tsx` (429 draft preservation), `tests/foundation/usage-packs-route.test.ts`, contract fixtures in `packages/contracts/tests/contracts.test.mjs`.

## Rules implemented

- There is no per-user wallet opt-in. The wallet is created after a verified top-up (owner clarification).
- The client never adds units. A purchase changes the balance only when the server returns its wallet.
- `cancelled` does not call the server. `pending` does not call the server. `granted`, `duplicate`, `pending`, and `refunded` come from the server outcome.
- `provider.finish` runs only when the server returns `store_finish: on_device`.
- On open, `provider.restore()` proofs are resent to the server. A proof is finished only when the server says so; a rejected proof stays for a later open.
- Packs are shown only for the device's own store.
- Voice time: seconds under 60, then whole minutes rounded down.
- Plan renewal wording uses `period_end`; "annual" wording uses `billing_period` from the entitlement.

## Unresolved dependencies and owner decisions

| Item | Owner / dependency | Current behaviour |
|---|---|---|
| Daily AI cap: whether purchased credits bypass it | Owner decision | Cap behaviour unchanged. The UI shows the plan allowance and does not describe a bypass rule. |
| Plan limits (AI 300 / voice 3600 s pro; 1000 / 10800 s pro_plus) | Owner decision (starting values in `plan.ts`) | Shown as returned by `GET /api/v1/usage`. |
| Real pack ids and sizes | DC-055 (`STORE_TOPUPS` config) | The server catalogue decides. No IDs are bundled in the app. |
| Pack price and localised store title | DC-057 type change | `getProducts` is typed to subscription `ProductKey` only. Pack rows show "price from store", not a price. |
| Store purchase provider | DC-057 | No provider is registered in this build. Purchase shows "not available in this build". |
| Server verification and refund handling for a real store | DC-067 adapter | Verification is on the server (PR #93). No production store adapter is registered, so no real purchase can complete yet. |
| Refund rule | Owner decision | `refunded` shows the server's message only. |
| Voice 429 draft preservation | No voice AI submit path | Only the command screen is tested for 429. The voice screen is a microphone test. |
| Web usage screen | Owner answer | Not built. The PR is native only. |
| Localisation | Product | English only. |

## Test results

- Mobile full run (`apps/mobile`, `npx jest`): 70 suites passed, 605 tests passed, 3 skipped (pre-existing skips). The first run hit cold-start 5s timeouts in two suites; reruns pass.
- `npx jest src/features/usage/__tests__/UsageScreen.test.tsx --selectProjects ios`: 11 passed.
- `npx tsc --noEmit` (apps/mobile): clean.
- `npx eslint` on the changed mobile and API files: clean.
- `npm run contracts:check`: 139 schemas, 72 HTTP operations.
- `npm run --workspace apps/api typecheck`: clean.
- `npx vitest run tests/foundation/usage-packs-route.test.ts`: 4 passed.
- `npm run test:contracts`: 87 passed (one earlier cold-start timeout; rerun clean).
- Web tests: not run. The web usage screen is not built.

## Assumptions

- When the server or device gives no packs, purchase is unavailable. This is the safe default.
- A failed purchase shows the server error message. The client makes no claim about whether a store charge happened.
- The plan allowance is shown as the server returns it. The daily AI cap rule is unchanged and undocumented, so the UI does not describe it.
