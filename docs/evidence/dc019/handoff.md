# SCRUM-25 / DC-019 — Automatic plan review experience

Group A implementation (Ahmet). Reviewer: Group C. Depends on DC-016 (planner API, on main), DC-017 (on main) and DC-018 (PR #22, not merged yet). This branch is stacked on `ahmet-dc-018`. Frontend only: no API, migration or contract change. Commands and the blob SHA of every changed file are in [verification.json](verification.json); raw output is in `logs/`.

## Follow-up to the Group C review of DC-018 (PR #22, 14 Dec)

The two blocking points raised on DC-018 apply here too, so they are closed for DC-019 as well:

| Point | Answer for DC-019 |
| --- | --- |
| Proof on the real API and database, not only the stand-in | New `tests/e2e/plan-review-live.spec.ts` runs `/plan` against the **built API server** and **PostgreSQL** (shared `tests/e2e/live-stack.ts`, from DC-018). Generate leaves `schedule_blocks` empty; with one placement deselected, Apply saves exactly that one block (`source = auto`, unlocked) at the time the success list shows; it shows as "Automatic" on `/schedule` after a reload and the deselected task is still waiting. Then availability is changed through the API after a new plan was made: the real API refuses Apply, the page says nothing was saved, `schedule_blocks` is unchanged, and a fresh plan applies. Every plan response is checked against DC-002. Part of `npm run test:e2e`, so CI runs it. |
| Screenshots | `screenshots/dc-019-review-390.png`, `-768.png`, `-1440.png`, `dc-019-applied-1440.png`, and one per live step (`dc-019-live-1-preview`, `-2-applied`, `-3-stale`). |
| Evidence on Node 22 / Playwright 1.66 | Re-run on Node 24.21.0 and Playwright 1.65.0 with the repository's own scripts. |

This branch also carries the DC-018 follow-up through merges of `ahmet-dc-018` (no rebase, so nothing is force-pushed).

## Behavior

`/plan` (was an empty placeholder; the Schedule page's "Build schedule" already links here) is the plan review.

- **Entry and options.** Range: rest of this week, next week, or both (always within the contract's 31 days, in the profile time zone). Q1 and Q2 are always planned; Q3 and Q4 can be included. "Re-place my automatic blocks" sends the open tasks whose blocks are automatic and unlocked as `replan_task_ids`; blocks the user set or locked are never moved.
- **Generate changes nothing.** `POST /plans` only stores a proposal. The page says so and shows when the preview expires.
- **Exact change preview.** Each placement shows the task, "Add <day time>" or "Move from <old> to <new>", and the reason with the quadrant name ("Q1 Do first: earliest available 30-minute slot."). A summary line counts what Apply will add and move.
- **Deselection.** Every placement has a checkbox. A deselected one stays listed as "Not selected: stays as it is"; Apply sends only the selected ids.
- **Unplaced list.** Every unplaced task stays visible with a plain label and fix: set a duration, set the priority, include Q3/Q4 and generate again, add availability, review the task. No AI or upgrade text.
- **Kept as they are.** Untouched blocks are counted. Server warnings are shown with task titles instead of raw ids.
- **Apply.** `POST /plans/{id}/apply` with `expected_version`, the selected ids and an idempotency key. Success is shown only from the API's answer and lists the blocks it saved; planner data is refreshed and "Open schedule" shows them.
- **Stale or expired.** STALE_PROPOSAL, EXPIRED_PROPOSAL, VERSION_CONFLICT, TIME_CONFLICT and NOT_FOUND say nothing was saved and the schedule is as it was, disable Apply and offer "Generate a new plan". An expired preview is flagged before Apply is tried.
- **Lost answer.** If the connection drops, the outcome is unknown: the page says so and Apply can be retried. The same idempotency key is reused for the same selection, so the plan is never applied twice. A new selection gets a new key.
- **Cancel.** "Discard preview" returns to the options and "Cancel" returns to the schedule. Neither calls the API.

## Files

- `apps/web/src/features/plan/` — `PlanReviewPage.tsx`, `review.ts` (pure logic), `plan.css`.
- `apps/web/src/features/RoutePage.tsx` — `/plan` renders the review.
- `apps/web/src/features/planner/PlannerPage.tsx` — `loadTasks` is exported and also returns each task's quadrant (for the "include Q3/Q4" fix). The planner page itself is unchanged.
- `tests/foundation/plan-review.test.ts`, `tests/e2e/plan-review.spec.ts` (now also writes the 768 and 1440 px preview screenshots).
- `tests/e2e/plan-review-live.spec.ts` — the real API and database run. Skipped locally when `DATABASE_URL` is not set; in CI a missing database fails it.
- `docs/evidence/dc019/screenshots/` — the seven screenshots above.

## Evidence

| Check | Result |
| --- | --- |
| Real API and database (`plan-review-live.spec.ts`) | pass. See the follow-up table above. |
| Whole repository (Node 24.21.0) | `npm run build`, `npm run typecheck`, `npm run lint` clean; `npm test` 512 passed, 3 skipped (the live AI provider test); `npm run test:e2e` 28 passed; `test:planner:db` 7 and `test:apply:db` 21 passed. |
| Unit tests (7 new) | pass: range bounds, reason text, add/move rows and summary, unplaced fixes without upsell, warnings, stale handling, idempotency keys. |
| E2E stand-in, 7 new tests | pass: generate saves nothing and selected apply persists (also seen on `/schedule`); unplaced and excluded tasks stay visible and Q3 can be included; discard changes nothing; stale proposal keeps the schedule and a fresh plan applies; move preview and manual block never moved; lost answer retried without double apply; keyboard and 390 px. |
| Planner | The e2e API runs the real DC-016 planner (`packages/domain/planner`) and follows `apply-plan.ts` for version, input snapshot and idempotency. Every plan request and response is checked against the DC-002 contract. |
| DC-018 regression | The 9 planner stand-in tests and the DC-018 live test still pass. |
| Mutation | Sending every placement, making a new key on each apply, and showing success before the answer each fail at least one test. Sending every placement also fails the live test (the real API saves both blocks, so "1 block was saved" never appears). Code restored afterwards. |

## Limitations

- The detailed cases (unplaced fixes, re-placing automatic blocks, lost answer and retry, keyboard) still use the in-memory stand-in; generate, selected apply, reload and the stale refusal also run on the real API and database.
- The live test signs in through a local identity provider, not a real Supabase project (see `tests/e2e/live-stack.ts`).
- The live test does not assert the exact proposed times, because they depend on the profile's planning gap (10 minutes by default); it checks that the saved block equals what the page reported.
- `createPlan` may answer 202 with a job reference by contract. The API answers 200 today; a 202 is shown as "not ready yet, try again", without polling.
- The range is chosen by week, not by custom dates. The planner never places a block before the current time.
- The "include Q3/Q4" fix uses the quadrant from the task detail; if it is unknown, the reason is shown without the include button.
- Stacked on DC-018: merge PR #22 first, then retarget this PR to `main`.
- Jira status is set by the owner; Group C reviews.
