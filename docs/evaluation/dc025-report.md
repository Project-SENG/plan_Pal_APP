# DC-025 Live intelligence and voice evaluation report

Generated 2026-12-16T07:40:20.955Z from commit `1e5332ddb58d9d116bef8459c2630859e9ff4fd9` by `tests/evaluation/write-report.ts`. Every number below comes from a recorded result file; a gate without complete live results is NOT RUN.

| Gate (Blueprint Section 12) | Result |
| --- | --- |
| Classification (live extractor and classifier, frozen holdout) | NOT RUN |
| Voice (24 real spoken commands) | NOT RUN |
| **Release evaluation gate** | **NOT RUN** |

## 1. Classification

### Labels

Dataset `tests/evaluation/classification/cases.json`: 60 synthetic cases (no real users), development 20 (16 clear, 4 ambiguous), holdout 40 (8 per quadrant, 8 ambiguous). Content SHA-256 `b63b94f4e49a90c8851d9107e27fb135811ed9b4c4f35a2b7a498474023e6325`.

**Not frozen.** The proposed labels still need PO and CR approval (`approved_label` on every case, then `freeze-labels.ts`). No holdout result can count until then.

### Label reachability before any run (diagnostic, not a result)

Ideal quotes for every case sent through the real DC-009 adapter and DC-011 policy (`check-labels.ts`, full table in `docs/evaluation/dc025-label-reachability.md`): 37/60 labels reachable; holdout clear 15/32 (Q1 4/8, Q2 3/8, Q3 2/8, Q4 6/8); holdout ambiguous 8/8.

**With the shipped code and these labels the classification gate cannot pass, whatever the model.** PO/CR decide per case (keep the label and accept the miss as a product follow-up, or relabel and replace the case) before the freeze.

| Cause (shipped verifier/policy) | Cases |
| --- | --- |
| date read as another subject's event ("… closes/ends <date>"), not the task deadline | H-Q1-01, H-Q1-02, H-Q1-07, H-Q1-08, H-Q2-02, D-Q3-02, D-Q3-03, D-Q3-04, H-Q3-03, H-Q3-04, H-Q3-05, H-Q3-07 |
| goal match rejected: the text shares fewer than 2 meaningful words with the goal | D-Q1-04, H-Q1-01, H-Q1-07, D-Q2-04, H-Q2-06, H-Q2-07 |
| explicit_low_impact phrase not in the verifier's wording list | H-Q3-01, H-Q3-07, H-Q4-04, H-Q4-07 |
| time_sensitive_consequence phrase not in the verifier's wording list | H-Q2-01, H-Q2-08 |
| "if it is not … by <date>" read as a negated action | D-Q1-02 |
| date has no deadline cue | H-Q3-02 |

### Holdout run

NOT RUN: no holdout run was recorded (`run-classification.ts --mode live --split holdout`).

### Development run (tuning only; never counted)

NOT RUN.

### Disagreements

No run recorded.

## 2. Voice commands

NOT RUN: no spoken session was recorded (see `tests/evaluation/voice/protocol.md`).

## 3. Automated checks that support the gates

| Check | Command | Result |
| --- | --- | --- |
| DC-025 harness tests | `node node_modules\vitest\vitest.mjs run tests/foundation/evaluation-harness.test.ts` | passed (Tests  43 passed (43)) |
| DC-025 typecheck | `node node_modules\typescript\bin\tsc -p tests/evaluation/tsconfig.json --noEmit` | passed |
| DC-025 lint | `node node_modules\eslint\bin\eslint.js tests/evaluation tests/foundation/evaluation-harness.test.ts` | passed |
| DC-025 evidence scripts syntax | `node --check docs/evidence/dc025/mutation-check.mjs` | passed |
| DC-025 voice snapshot tool syntax | `node --check tests/evaluation/voice-snapshot.mjs` | passed |
| DC-025 mutation check | `node docs/evidence/dc025/mutation-check.mjs` | passed (35/35 mutations caught) |
| Label reachability (ideal quotes through the real DC-009 adapter and DC-011 policy; diagnostic) | `node --import tsx tests/evaluation/check-labels.ts` | passed (labels reachable with ideal quotes: 37/60 \| holdout clear 15/32 \| ambiguous 8/8) |
| Offline wiring run (60 cases, never counts as live) | `node --import tsx tests/evaluation/run-classification.ts --mode offline --split all` | passed (CLASSIFICATION GATE: NOT_RUN) |
| Full unit suite | `npm test` | passed (Tests  597 passed \| 3 skipped (600)) |
| DC-021 command fixtures (all 8 intents, Section 12) | `vitest run tests/foundation/command-resolve.test.ts` | not on this branch: DC-021 is not merged here (assistant sandbox: 63 passed, docs/evidence/dc025/sandbox-precheck.txt) |
| DC-011 locks, approaching deadlines and context refresh (PostgreSQL) | `npm run test:classification:db` | not run here (no DATABASE_URL) |

## 4. Limitations

- The cases are synthetic personas written for this evaluation; they test the policy and extractor on realistic wording, not on real users' data.
- The labels encode the Blueprint Section 4 policy as PO and CR read it; a different reading changes the expected quadrant, which is why they are approved and frozen before the holdout run.
- One holdout run measures one model and prompt version; a change to either needs a new run (the old result does not carry over).
- Voice results depend on the speakers, microphones and rooms used; they are recorded but not representative of every accent or environment.
- The write check covers the database rows a command could change for the evaluation account; it does not observe other accounts.
