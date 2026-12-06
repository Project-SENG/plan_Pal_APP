# DC-009: Review fix verification

**Ticket:** DC-009 / SCRUM-15 · **Author:** C (Marie) · **Reviewer:** B
**Branch:** `feature/dc-009-classification-adapter`

This file traces every finding from Group B's reviews to the code change that fixed it and the regression test that proves the fix. All tests use **controlled provider output** (the same method B used to reproduce each case). Every adapter result in the regression suites is also validated against the shared DC-002 `Evidence` schema.

Each fix was also checked the other way round: when the fix is temporarily removed, the listed regression tests fail. The counts are in the "Proven by" column.

## Round 1: review of `526965f`

| # | Finding | Fix (fixed in `3c3c164`) | Regression tests | Proven by |
|---|---|---|---|---|
| 1 | Result did not validate against the DC-002 `Evidence` validator (missing `critical_obligation`, `deadline_candidate`, `duration_candidate_minutes`…). Quadrant should be left to DC-010. | Output is now exactly `#/$defs/Evidence`. Quadrant, important and urgent were removed. Verified spans moved to a separate `trace`. Deadlines became UTC instants, and durations 15–480 minutes. | `contract.test.ts` › *Finding 1: evidence matches the DC-002 Evidence contract* (validates results against `packages/contracts/schemas/contracts.schema.json`) | Missing field → 8 fail; extra `quadrant` → 8 fail; date instead of UTC instant → 6 fail |
| 2 | Unrelated goal evidence accepted: "Ask QA first" for "Run a half marathon". | Goal-support check (`support.ts`): the quote must share meaningful words with the goal. | `review-findings.test.ts` › *rejects 'Ask QA first' as evidence for 'Run a half marathon' (reported case)* | 2 fail |
| 3 | "The office closes Friday, but send the build next week" set Friday as the deadline. | Deadline-relationship check (`relations.ts`): needs a deadline cue, and the clause must not be about another event. | `review-findings.test.ts` › *'The office closes Friday, but send the build next week' (reported case)* | 5 fail |

## Round 2: re-review of `3c3c164`

| # | Finding | Fix (fixed in `ab5f1fa`) | Regression tests | Proven by |
|---|---|---|---|---|
| 1 | "Cancel my marathon registration" accepted for "Run a half marathon". A shared word alone isn't support. | At least 2 shared meaningful words (1 if the goal has only one), and a contradicting clause ("cancel", "quit", "stop", "withdraw", "no longer"…) rejects the match. | `re-review-findings.test.ts` › *rejects 'Cancel my marathon registration' for 'Run a half marathon' (reported case)* + 11 variants | 9 fail |
| 2 | "The vendor must pay by Friday" accepted as the deadline for sending a build. | Another actor's action (a subject other than *I/we/you*, plus a modal or 3rd-person verb) is a separate event. With no own deadline → needs_clarification. With a clear own deadline → kept as context only. | `re-review-findings.test.ts` › *'The vendor must pay by Friday' is not the deadline for sending a build (reported case)* + 11 variants | 7 fail |
| 3 | "Pick a wallpaper" accepted as evidence for `critical_obligation`. | Flag-support check (`flags.ts`): a quote counts only if its clause contains wording that shows the flag. Otherwise the flag is `null`. The same rule applies to `false`, so missing evidence never becomes a silent Q4 in DC-010. | `re-review-findings.test.ts` › *'Pick a wallpaper' is not evidence of a critical obligation (reported case)* + 8 variants | 5 fail |

## Round 3: follow-up on `ab5f1fa` (negation)

| # | Finding | Fix (commit after `ab5f1fa`; see `verification.json`) | Regression tests | Proven by |
|---|---|---|---|---|
| 1 | "Do not send the build by Friday" set Friday as the deadline. | A negated action before the date (do not / don't / never / must not / no need to) is never a deadline → needs_clarification. Reminders ("don't forget to…") and "not later than" still count. | `follow-up-findings.test.ts` › *'Do not send the build by Friday' leaves the deadline unset and asks (reported case)* + 12 variants | 6 fail |
| 2 | "Picking wallpaper is not required" set `critical_obligation = true`. | Signal words only count when not negated ("not required", "isn't mandatory", "no late fee"). A positive claim is also rejected when the same clause has opposite wording ("optional", "not required"). | `follow-up-findings.test.ts` › *'Picking wallpaper is not required' => critical_obligation is not true (reported case)* + 11 variants | 5 fail |

## How to re-check every reported case

```powershell
npx vitest run tests/integration/classification -t reported.case --reporter=verbose
```

This runs only the 7 tests named "(reported case)". All 7 must pass. The saved output is in [`review-cases.log`](review-cases.log).
