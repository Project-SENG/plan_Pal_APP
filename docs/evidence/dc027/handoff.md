# DC-027 handoff: complete product end-to-end verification

Status: **implemented and green in CI** (PlanPal CI run #197 on `m-dc-027`, commit f4afb3b: 90 Playwright tests passed, 1 skipped; all unit, integration and DB suites passed). The specs were not run on a local machine; every result below comes from CI.

## What was added

| File | What it proves |
|---|---|
| `tests/e2e/journey-live.spec.ts` | Manual journey on the built API and PostgreSQL: sign-in, context, capture in the UI, hand prioritisation, plan preview (saves nothing), apply, move a block, reload, sign out, sign back in. The AI provider stand-in refuses every request and the test asserts it was called 0 times. |
| `tests/e2e/journey-isolation-live.spec.ts` | Another account's task is refused on every route and nothing leaks or changes. A refused classification or clarification leaves manual work untouched and editable. A stale version gets 409. |
| `tests/e2e/journey-voice-live.spec.ts` | Speech (fake microphone, local transcription stand-in) becomes a saved task, which is then prioritised and scheduled. Labelled as a stand-in. |
| `docs/evidence/dc027/defect-register.md` | Findings, gaps and the failure cases. |
| `docs/evidence/dc027/live-voice-evidence.md` | Template for real voice evidence, kept separate. |

No product code, schema, stack, visual token or acceptance threshold was changed. The specs reuse `tests/e2e/live-stack.ts` unchanged, so each spec has its own database and API port.

## Where it must be applied

DC-027 depends on DC-013, DC-019, DC-023, DC-024, DC-025 and DC-026. At the time of writing, DC-023 to DC-026 are in open PRs. Branch from the integrated branch (or from `main` once they are merged), not from today's `main`. See defect D-01.

## Commands

```
npm ci
docker compose up -d postgres
npm run build
npm run db:migrate
npx playwright install chromium
npm run test:e2e
```

To run only the new specs: `npx playwright test tests/e2e/journey-` (with `E2E_WEB_ORIGIN` set by `npm run test:e2e`, which starts the web server).

CI already runs `npm run test:e2e`, and `playwright.config.ts` picks up every spec in `tests/e2e`, so no workflow change is needed. The CI report is the Playwright report of that step.

## Results

| Spec | Result | Run |
|---|---|---|
| journey-live | passed | PlanPal CI #197 |
| journey-isolation-live | passed | PlanPal CI #197 |
| journey-voice-live | passed (speech stand-in) | PlanPal CI #197 |
| Whole e2e suite | 90 passed, 1 skipped (the real-zoom test, which CI skips by design) | PlanPal CI #197 |

After review (B, PR #41) the voice spec was tightened: it keeps the spoken transcript, the stand-in model returns the spoken text as the title only if its request contains it, and the test waits for real audio samples. The final head commit f68a489 is green: PlanPal CI #206 (push) and #207 (pull request #41), 90 e2e tests passed. The results table above (run #197) was the first green run; the specs were then changed only as described here.

Runs #184 to #196 on the same branch failed while the new specs were being corrected against the real stack (see the defect register). Those failures were wrong expectations in the new tests, not product bugs.

## Acceptance checklist from the ticket

| Requirement | Where | State |
|---|---|---|
| Core journey passes on a clean seed | `journey-live.spec.ts` (fresh migrated database per spec) | passed in CI #197 |
| Cross-account IDs fail | `journey-isolation-live.spec.ts` | passed in CI #197 |
| Provider failure preserves manual work | `journey-isolation-live.spec.ts`, `journey-live.spec.ts` (provider refuses all) | passed in CI #197 |
| Stale plan handled | `plan-review-live.spec.ts` (DC-019), already in the repo | exists |
| Stale classification handled | not covered by a browser test (defect D-03); `test:classification:db` covers it | **gap** |
| Real voice evidence linked separately | `live-voice-evidence.md` | **empty, needs a real run** |

## Limitations

- The specs were not run locally. Several CI runs failed on wrong expectations in the tests (moved-block lock state, the `/voice` page flow, the plan date range, schedule versions and task duration). All are corrected.
- A block moved by hand from an automatic plan becomes `manual` but not `locked`. The journey records this as an annotation and does not assert it. The product owner should confirm it is intended (defect D-06).
- Review gaps recorded in the defect register: the provider-failure case accepts any 4xx/5xx and may be refused before the provider is reached (D-08); the manual journey sets the second priority through the API and has no classify or clarify step (D-09).
- The stale-classification and clarify-with-open-questions paths need a provider-classified task. They are not exercised end to end here.
- The identity provider is a local stand-in (as in every live spec). The AI and transcription providers are stand-ins. Nothing here is live-provider evidence.
