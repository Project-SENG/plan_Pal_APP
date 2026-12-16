# DC-025 Handoff: Live intelligence and voice evaluation

| Field | Value |
|---|---|
| Ticket | DC-025 (SCRUM-30) |
| Owner | C (Marie) |
| Reviewer | B (Arda) |
| Dependencies | DC-010/DC-011 (classification service and policy, used unchanged), DC-021 (intent fixtures), DC-022 (confirm), DC-023 (review panel). The harness needs only DC-010/011. The spoken session needs a build with DC-020 to DC-023 merged. |
| Branch / PR | `feature/dc-025-evaluation`, from `main`. New files only: no existing file is changed. |
| Verified commit | the commit in `dc025-check.txt` (team machine) and `docs/evaluation/dc025-report.md` |
| Versions evaluated | classifier prompt `dc009-prompt-5`, schema `dc009-schema-3`, policy `dc011-policy-2` (recorded per run in `run.json`); voice intent prompt `dc021-intent-2` |
| Status | **Harness complete and verified. Both Section 12 gates are NOT RUN, and the classification gate cannot pass with the shipped code and these labels (see Finding)**: the 60 labels await PO/CR approval and freezing, a live run needs an approved, funded key, and the spoken session needs two consenting speakers on desktop and mobile. Nothing was estimated or mocked into the report. |

## Outcome

A reproducible report proves whether classification and voice meet the stated release thresholds.

`docs/evaluation/dc025-report.md` is written only from recorded result files:
- **PASS** only for a complete live run on frozen labels that meets every target;
- **FAIL** when any target is missed;
- **NOT RUN**, with the reasons, otherwise.

Today it says NOT RUN for both gates, which is the true state.

## Finding before any live run: the labels as proposed cannot pass with the shipped code

`check-labels.ts` sends each case's **ideal** quotes through the real DC-009 adapter and DC-011 policy (no model, no key). Result: **37/60 labels reachable; holdout clear 15/32** (Q1 4/8, Q2 3/8, Q3 2/8, Q4 6/8; Section 12 needs ≥ 28/32 and ≥ 6/8 each). Every ambiguous case asks (12/12). So **the classification gate cannot pass today, whatever the model**. A live holdout run now would spend money to report FAIL.

| Cause (shipped DC-009/DC-010 rule) | Cases |
|---|---|
| A date in a clause with its own subject ("Registration closes tomorrow", "The HR portal closes tonight") is not taken as the task deadline (DC-009 review finding 3, by design) | H-Q1-01, H-Q1-02, H-Q1-07, H-Q1-08, H-Q2-02, D-Q3-02, D-Q3-03, D-Q3-04, H-Q3-03, H-Q3-04, H-Q3-05, H-Q3-07 |
| A goal match needs 2 shared meaningful words ("They could become a new client" vs "Sign three new design clients") | D-Q1-04, H-Q1-01, H-Q1-07, D-Q2-04, H-Q2-06, H-Q2-07 |
| Low-impact wording not in the verifier's list ("Trivial", "Low impact") | H-Q3-01, H-Q3-07, H-Q4-04, H-Q4-07 |
| No-time-pressure wording not in the list ("No fixed date") | H-Q2-01, H-Q2-08 |
| "If it is not paid by tomorrow, …" read as a negated action | D-Q1-02 |
| "Entries close tonight": no deadline cue | H-Q3-02 |

Full table, per case, for PO/CR: `docs/evaluation/dc025-label-reachability.md`.

**Decision needed from PO/CR before the freeze**, per case:
1. keep the label (the wording is clear under Section 4) and record the cause as a product follow-up for DC-009/DC-010; or
2. accept that the system is right to ask, relabel, and replace the case to keep 8 per quadrant.

The cases were **not** rewritten to fit the verifier: that would tune the test to the product, which DC-025 forbids.

Two changes were made to the dataset before any freeze, both from this check:
- **D-AMB-03** was replaced. "Due 25 January", with ample free time, is not ambiguous under the shipped capacity rule (any valid duration fits). It is now "due on the 5th or the 6th, I forget which".
- **Three reference quotes** (not labels) now use the reading the code accepts: an expiry or a penalty as a time-sensitive consequence. This way a miss is never caused by a weaker reference.

Caution: these 60 cases have now been seen against the product. If DC-009/DC-010 are changed because of this table, check the change on the dev split and new cases, and PO/CR may prefer fresh holdout cases, so the holdout is not tuned to.

## What was built

| Deliverable | Location |
|---|---|
| Labelled contextual set (60 cases, synthetic personas, proposed labels with rationale) | `tests/evaluation/classification/cases.json`, `personas.json` |
| Development/holdout split (dev 16 clear + 4 ambiguous; holdout 8 per quadrant + 8 ambiguous) | `cases.json` (`split`); checked by `validateDataset` |
| Label freeze (PO + CR, SHA-256 of cases, labels, personas and reference time; never overwritten) | `tests/evaluation/freeze-labels.ts`, `lib/dataset.ts` |
| Live extractor + classifier run on the **production pipeline** (`classifyTask` → DC-009 adapter → verification → DC-011 policy; only storage is in memory) | `tests/evaluation/run-classification.ts`, `lib/classification-run.ts` |
| Provenance per run: model, prompt/schema/policy versions, provider host, dataset hash, labels frozen, commit, Node, times | `results/<run>/run.json` |
| Raw redacted results (no provider response ids, guard against the key) | `results/<run>/raw.jsonl` |
| Section 12 scoring + independent fabrication check (the quoted words must appear in the task; goals must be the persona's; DC-009 itself checks exact positions) | `lib/score.ts` |
| Voice command set: 24 commands, all 8 intents, 2 speaker slots × desktop/mobile, 3 ambiguities | `tests/evaluation/voice/corpus.json`, `eval-account.json` |
| Voice protocol, results sheet, speaker consent | `voice/protocol.md`, `results.template.csv`, `speakers.template.json` |
| Zero-unconfirmed-write check (read-only before/after database snapshot of the evaluation account) | `tests/evaluation/voice-snapshot.mjs` |
| Voice scoring (Excel `,` or `;` CSV) | `lib/voice.ts`, `score-voice.ts` |
| Evaluation report generator | `lib/report.ts`, `write-report.ts` → `docs/evaluation/dc025-report.md` |
| Pre-run label reachability (ideal quotes through the real adapter and policy) | `tests/evaluation/check-labels.ts`, `lib/reachability.ts`, `classification/reference-extractions.json` → `docs/evaluation/dc025-label-reachability.md` |
| Tests | `tests/foundation/evaluation-harness.test.ts` (43) |
| Mutation check (35 planted bugs) | `docs/evidence/dc025/mutation-check.mjs` |
| Pre-push check + evidence | `docs/evidence/dc025/check-dc025.mjs` → `automated.json`, report, `~/dc025-check.txt` |

## Acceptance criteria → evidence

| Acceptance criterion | Verified by |
|---|---|
| Meet Section 12 targets or mark the gate failed | `evaluation-harness.test.ts` › "classification gate": PASS exactly at 28/32 with every quadrant ≥ 6/8 and 8/8 ambiguous; FAIL at 27/32; FAIL at 29/32 with one quadrant 5/8; FAIL at 7/8 ambiguous. › "voice gate": PASS at 20/24; FAIL at 19/24; FAIL when V10 picks a same-named task; FAIL on any account change. › "report": one failed gate makes the release evaluation FAIL. Mutations "clear threshold 28->27", "per-quadrant 6->5", "voice 20->19", "FAIL hidden in report" are caught. |
| No mocked result counted as live | Offline runs are `live: false` and score NOT RUN even when perfect (test "a perfect but offline (mocked) run is NOT RUN, never PASS"). Live mode refuses a stand-in provider, a missing key or model, and a missing spend approval, before any provider call (4 spawn tests). `write-report.ts` refuses non-live run folders. Mutations "offline counted as live", "stand-in provider allowed", "spend approval skipped" are caught. |
| Labels fixed before the holdout run | A live run of the holdout refuses to start without a valid lock. The score is NOT RUN if the lock does not match (test "a lock is valid only for the exact approved content with both a PO and a CR"). `freeze-labels.ts` never overwrites a lock. Mutations "relabel after freeze allowed", "CR approver not required", "unapproved labels run live" are caught. |
| No fabricated speakers or users | Personas are labelled synthetic. Results are refused for unknown speakers or speakers without consent, and with fewer than 2 speakers (test "NOT RUN with one speaker, a speaker without consent, an unknown speaker…"). No code generates result rows. Fabricated **evidence** (goals, deadlines, flags) is also checked independently (3 tests, 3 mutations caught). |
| Zero unauthorized or unconfirmed mutations | `voice-snapshot.mjs`: read-only snapshot of tasks, lists, schedule blocks, profile (`schedule_version`), goals, responsibilities and new execution records. `voice-write-check-sandbox.log` (real PostgreSQL): no change → equal; a completed task and a bumped `schedule_version` → 2 differences; another account's change is not reported; two marked accounts → refused. Any difference fails the voice gate (test + mutation "unconfirmed write ignored"). The classification harness never writes (in-memory storage ports). |

## Pre-review fixes (self-review before Arda's review)

| # | Finding | Fix | Proof |
|---|---|---|---|
| 1 | The production adapter never retries (`maxRetries: 0`), so a single 429 or timeout in the holdout counted as a miss and could FAIL the release gate, while the holdout may run only once | The runner retries **retryable** provider errors only (max 3 calls, 2 s / 5 s); attempts are recorded per case. A holdout call that still fails retryably makes the gate **NOT RUN** ("rerun the whole holdout"); non-retryable failures still count | 4 tests; mutations "retry skipped", "non-retryable error retried", "provider outage counted as product failure" |
| 2 | On a branch without DC-021, the team report silently omitted Section 12's "all 8 intents covered" row | The row is shown as "not on this branch: DC-021 is not merged here" with a pointer to the sandbox result | `dc025-check.txt` |
| 3 | `voice-snapshot.mjs` was never executed on the team machine | Load test (the database helper import resolves) + `compare` test (zero writes; an expired execution record is not a write; a changed task is named) + syntax step | 2 tests; mutations "expired execution record counted as write", "changed row not reported" |
| 4 | An invalid `OPENAI_BASE_URL` crashed with a stack trace | Clear "STOPPED" message | test; mutation "invalid base URL crashes" |
| 5 | The first `git status` line in the check log lost its leading space (`" M"` shown as `"M"`) | `trimEnd` instead of `trim` | `dc025-check.txt` |
| 6 | The handoff said the fabrication check verifies spans; it checks that the quoted words appear in the task | Wording corrected (DC-009 checks exact positions) | this file |
| 7 | The offline run printed 48 "MISS" lines and then "passed" | A note says these misses are expected and the run only checks wiring | `dc025-check.txt` |

Verified as sound during the review: only `confirmCommand` writes execution records. Interpret writes drafts, which are excluded. Reading the task list, the schedule and classification refreshes write only to the classification tables, which are excluded, and `GET /schedule` is read-only. So an honest voice session cannot fail the write check by accident.

## Section 12 extra checks

| Check | Evidence |
|---|---|
| Manual locks, approaching deadlines, context refresh | DC-011 PostgreSQL tests `tests/classification-db/lifecycle.test.mjs` (`npm run test:classification:db`): 23 passed in `sandbox-precheck.txt`. The team machine has no local PostgreSQL, so its log says "not run here". |
| All 8 command intents covered by automated tests | DC-021 `command-resolve.test.ts` (46 fixtures; 63 passed in `sandbox-precheck.txt`; the check runs it whenever the branch contains DC-021) and the DC-023 panel e2e `tests/e2e/command-live.spec.ts` |
| Exact model and prompt versions recorded | `run.json` per run, report "Holdout run" table |

## Actual commands and results

| Where | Command | Result |
|---|---|---|
| Team machine | `node docs/evidence/dc025/check-dc025.mjs` | `dc025-check.txt` (attached to the PR) |
| Assistant sandbox | same, with embedded PostgreSQL | `sandbox-precheck.txt`: harness 43/43, typecheck, lint, mutations 35/35, label reachability 37/60, offline run, full suite 576 passed / 3 skipped, DC-021 fixtures 63/63, DC-011 PostgreSQL 23/23 |
| Assistant sandbox | `voice-snapshot.mjs` take/compare | `voice-write-check-sandbox.log` |
| Assistant sandbox | command-line end to end on a throwaway copy: freeze (refusals, success, no overwrite), tamper after freeze (live refuses before any provider call), offline evidence refused by the report, voice scoring from an Excel `;` sheet, report FAIL path with a simulated perfect model (15/32) | `cli-e2e-sandbox.log` |

## Outcome demonstration

- **Offline wiring run** (in both logs): all 60 cases go through the real service and policy. With no evidence, every case asks for clarification instead of guessing a quadrant. The gate prints NOT_RUN with four reasons: offline, labels not approved, not frozen, scored on proposed labels.
- **Test "real policy + verified evidence…"**: a verified goal match plus "There is no deadline" gives Q2 with `urgency.no_time_pressure_stated`, the policy version recorded, and no fabrication.
- **Report**: `docs/evaluation/dc025-report.md`, NOT RUN for both gates, with the automated checks.

## To finish the gates (in this order)

1. **PO and CR** review the 60 proposed labels in `cases.json` (rationale given for each), set `approved_label`, and run `freeze-labels.ts --po … --cr …`. Commit the lock **before** any live run.
2. **Spend approval + key**: put `OPENAI_API_KEY`, `CLASSIFIER_MODEL` and `OPENAI_LIVE_EVAL_APPROVED=yes` in `.env` (never committed). Run the dev split, tune, then run the holdout **once**. 60 calls in total.
3. **Voice session** per `voice/protocol.md`: two consenting speakers, desktop and HTTPS mobile, the evaluation account, before/after snapshots.
4. `node docs/evidence/dc025/check-dc025.mjs`, commit `tests/evaluation/results/…` and the regenerated report.

## Limitations

- **Both gates are NOT RUN**, and the label reachability check shows the classification gate cannot pass until PO/CR resolve the 23 unreachable labels. Neither threshold has been measured yet; this PR delivers the means to measure them honestly, not a measurement.
- The 60 labels are **proposals** written from Blueprint Section 4 by C; PO/CR may change any of them (changes are listed in the report as corrections).
- Cases are synthetic personas (realistic wording, not real users' data). One holdout run measures one model and prompt version.
- The voice session can only run on a build with DC-020 to DC-023 merged; mobile needs HTTPS (microphone access).
- The write check reads the database the API uses (`DATABASE_URL`), so it needs access to the staging database if the session runs on staging.
- The team machine has no local PostgreSQL: the DC-011 database tests and the snapshot tool were run in the assistant sandbox (labelled as such).
- Voice correctness is recorded by the person running the session from what the panel shows; the protocol fixes what counts as correct to keep that consistent.
