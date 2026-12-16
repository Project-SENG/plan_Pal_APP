# DC-027 defect register

Status: **the new specs pass in CI** (PlanPal CI #197 on `m-dc-027`). Rows below record what was found while getting them to run against the real stack.

| ID | Found by | Severity | Finding | Status |
|---|---|---|---|---|
| D-01 | Review of branches | Blocker for sign-off | DC-023, DC-024, DC-025 and DC-026 are in open PRs, not in `main`. The ticket depends on them, so DC-027 can only be accepted on a branch that contains them (the `arda-dc-0xx` chain up to `arda-dc-028`, or `main` after those PRs merge). | Mitigated on `m-dc-027` (built from `arda-dc-028`, with DC-026 via PR #38 and DC-025 via PR #39 merged in). Still open for `main` until the stacked PRs land. |
| D-02 | Review of README | Low | The README says the API has no task, auth or provider services. `main` already has identity, tasks, classification, planner, apply and voice. The README is out of date. | Open |
| D-03 | Review of coverage | Gap | The stale-classification case (a title/notes/consequence edit marks a provider classification stale, and `clarify` then returns 409) needs a provider-classified task. That needs a plan/consent setup and a provider fixture that these specs do not build. It is covered by `npm run test:classification:db` (DC-011), not by a browser journey. | Open: add a live e2e once a provider fixture exists |
| D-04 | Review of evidence | Blocker for sign-off | There is no real (live-provider) voice evidence. `journey-voice-live.spec.ts` uses Chromium's fake microphone and a local transcription stand-in and says so. Real evidence goes in `live-voice-evidence.md` and is linked separately. | Open |
| D-05 | Review of specs | Check | `voice-live.spec.ts` looks for the heading "Voice capture" on `/voice`, while `command-live.spec.ts` (DC-023) uses "Type or speak a command" on the same route. | Resolved: no conflict. `voice-live.spec.ts` on the integrated branch also expects "Type or speak a command". My first spec used the wrong heading and the old add-as-task flow; it now follows the command flow (preview, confirm). |
| D-06 | CI run #184 | Question for product owner | A block moved by hand from an automatic plan is saved as `source: manual` but `locked: false`. The journey spec first expected `locked: true`. The ticket does not say which is right, so the spec records the value and does not assert it. | Open: confirm intended behaviour |
| D-07 | CI runs #185 to #196 | Test-only | New specs had wrong expectations against the real stack: plan preview needs an explicit `from`/`to` range, a block needs a task duration plus `expected_task_version` and `expected_schedule_version`, and the voice page now goes through command preview and confirm. | Fixed in the specs; no product change |
| D-08 | Review of PR #41 (B) | Weak assertion | In `journey-isolation-live.spec.ts` the provider-failure case accepts any status of 400 or above and only records `providerCalls`. With no consent or plan the request can be refused before the provider is reached, so the test proves manual work survives a refused request, not specifically a provider outage. The provider-outage paths are covered by DC-025 and DC-029 tests. | Open: needs a consented and funded account fixture to force a real provider call |
| D-09 | Review of PR #41 (B) | Gap | The manual journey sets the second priority through the API and does not run classify or clarify, which the ticket lists. It covers manual prioritisation only. Same missing provider fixture as D-03. | Open, linked to D-03 |
| D-10 | Review of PR #41 (B) | Fixed | The voice spec overwrote the transcript and its stand-in model ignored its input, so it did not prove the task came from what was spoken. It also used a fixed 1.5 second wait. | Fixed: the transcript is kept, the stand-in returns the spoken text as the title only if the request contains it, and the test waits for real audio samples |

## Failure cases the new specs record

Each spec adds a `failure-case` annotation with the status the API returned, so the Playwright report lists them.

| Case | Expected | Result |
|---|---|---|
| Another account's task: GET, PATCH, priority, classify, clarify, schedule, delete | 404 for GET and priority, never 2xx, no data echoed, nothing changed | asserted in the spec; passed in CI #197 |
| AI provider refuses classification | 4xx or 5xx, task and manual priority unchanged, manual edit and plan preview still work | asserted in the spec; passed in CI #197 |
| Clarify on a task with no open questions | 422, nothing changed | asserted in the spec; passed in CI #197 |
| Stale version on PATCH | 409, newer data kept | asserted in the spec; passed in CI #197 |
| Stale plan on apply | covered by `plan-review-live.spec.ts` (DC-019): nothing saved, apply disabled | already in the repo |
