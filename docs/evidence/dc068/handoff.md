# DC-068 handoff: usage dashboard and top-up purchase (UI portion)

Status: UI and view-model work only. Server verification, plan allowance display, and real packs are not built. Draft PR, not approved, not merged.

## What is built

- `app/usage.tsx` route ("Usage and credits"), linked from Settings and registered in the signed-in stack.
- `src/features/usage/api.ts`: `GET /api/v1/wallet` and `POST /api/v1/wallet/purchases` (contract from PR #93 / DC-067). Responses are validated; a mismatch throws.
- `src/features/usage/model.ts`: pure rules. Wallet and purchase parsing, amount formatting, top-up access, outcome messages.
- `src/features/usage/UsageScreen.tsx`: loading, error with retry, signed-out state, wallet history, and pack selection. Balances come only from the server.
- `src/features/usage/copy.ts`: English copy. Amounts use `Intl`.
- Tests: `__tests__/model.test.ts` and `__tests__/UsageScreen.test.tsx`.

## Rules implemented

- There is no per-user wallet opt-in. The wallet is created after a verified top-up (owner clarification).
- The client never adds units. A purchase changes the balance only when the server returns its wallet.
- `cancelled` does not call the server. `pending` does not call the server. `granted`, `duplicate`, `pending`, and `refunded` come from the server outcome.
- `provider.finish` runs only when the server returns `store_finish: on_device`.
- Packs are shown only for the device's own store.
- Voice time: seconds under 60, then whole minutes rounded down.

## Unresolved dependencies and owner decisions

| Item | Owner / dependency | Current behaviour |
|---|---|---|
| Daily AI cap: whether purchased credits bypass it | Owner decision | Not shown. The plan allowance is not shown. |
| Plan allowance, daily caps, annual reset window | DC-066 (no usage route on main) | Not shown. No invented API. |
| Real pack ids and sizes | DC-055 / DC-067 `STORE_TOPUPS` | `packs` is empty in the route. Purchase shows "no packs". |
| Store purchase provider | DC-057 | No provider is registered in this build. Purchase shows "no provider". |
| Server verification and refund handling | DC-067 (PR #93, not merged) | `/api/v1/wallet` is on PR #93 only. On main the wallet call shows an error state. |
| Refund rule | Owner decision | `refunded` shows the server's message only. |
| Web usage screen | Needs a shared-model location decision | Not built. |
| Localisation | Product | English only. |

## Test results

- `npx jest src/features/usage`: 38 passed (19 per platform project).
- `npx jest` (apps/mobile): 68 suites passed, 557 tests passed, 3 skipped.
- `npx tsc --noEmit`: clean.
- `npx eslint` on the changed files: clean.
- Web tests: not run. The web usage screen is not built.

## Assumptions

- When the server or device gives no packs, purchase is unavailable. This is the safe default.
- A failed purchase shows the server error message. The client makes no claim about whether a store charge happened.
