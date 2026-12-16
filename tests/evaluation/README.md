# DC-025 Live intelligence and voice evaluation

A reproducible evaluation of the release thresholds in Blueprint Section 12. Every number in
`docs/evaluation/dc025-report.md` comes from a result file in `tests/evaluation/results/`. A gate
without complete live results is reported as **NOT RUN**, never estimated.

| Rule (DC-025 acceptance) | How the harness enforces it |
| --- | --- |
| Labels fixed before the holdout run | `freeze-labels.ts` writes `classification/labels.lock.json` (SHA-256 of cases, labels, personas, reference time, PO and CR names). A live holdout run refuses to start without a matching lock, and the score is NOT RUN if anything changed after the freeze. |
| No mocked result counted as live | Offline runs are marked `live: false` and always score NOT RUN. Live runs refuse a stand-in provider (`OPENAI_BASE_URL` other than api.openai.com). |
| No fabricated speakers or users | Personas are labelled synthetic. Voice results are refused for any speaker not in `speakers.json` with recorded consent. Nothing generates result rows. |
| Zero unauthorized or unconfirmed mutations | Every spoken command is cancelled. A read-only database snapshot before and after the session must be identical. |
| Meet Section 12 targets or mark the gate failed | `lib/score.ts` and `lib/voice.ts` apply the targets exactly. Any missed target is FAIL. |

## Layout

```
classification/personas.json      synthetic personas (goals, responsibilities, timezone) + reference time
classification/cases.json         60 cases: dev 20 (16 clear + 4 ambiguous), holdout 40 (8 per quadrant + 8 ambiguous)
classification/labels.lock.json   created by freeze-labels.ts after PO/CR approval (not present until then)
classification/reference-extractions.json  ideal quotes per case (DC-009 model-output format) for check-labels.ts
voice/corpus.json                 24 commands, all 8 intents, 2 speaker slots x desktop/mobile, 3 built-in ambiguities
voice/eval-account.json           the tasks the evaluation account must hold before the session
voice/protocol.md                 how to run the spoken session
voice/results.template.csv        one row per spoken command (Excel is fine, "," or ";")
voice/speakers.template.json      pseudonymous speakers with consent
lib/                              dataset, runner, scoring, voice scoring, report (unit-tested)
run-classification.ts             runs cases through the production pipeline (classifyTask -> DC-009 adapter -> policy)
check-labels.ts                   pre-run label reachability (diagnostic)
freeze-labels.ts                  freezes the approved labels
voice-snapshot.mjs                read-only before/after snapshot of the evaluation account
score-voice.ts                    scores a recorded voice session
write-report.ts                   writes docs/evaluation/dc025-report.md
results/                          live results only (offline runs go to the temp folder)
```

## Steps

0. **Check that every label is reachable** (no model, no key):

   ```
   node --import tsx tests/evaluation/check-labels.ts
   ```

   It sends each case's ideal quotes (`classification/reference-extractions.json`) through the real DC-009 adapter
   and DC-011 policy and writes `docs/evaluation/dc025-label-reachability.md`. A label not reached there cannot be
   reached by any model with the shipped code. PO/CR use that table in step 1. It is a diagnostic: never counted,
   never used to tune prompts.

1. **PO and CR approve the labels** before any tuning or measuring. In `classification/cases.json`, set
   `approved_label` on every case (keep `proposed_label` as written; a different approved label is recorded as a
   correction in the report). Then:

   ```
   node --import tsx tests/evaluation/freeze-labels.ts --po "PO name" --cr "CR name"
   ```

   Commit `cases.json` and `labels.lock.json` together. The freeze refuses to overwrite an existing lock.

2. **Development run** (tuning allowed, never counted). In `.env`, set `OPENAI_API_KEY`, `CLASSIFIER_MODEL` and,
   once the spend is approved, `OPENAI_LIVE_EVAL_APPROVED=yes`. The key stays in `.env`, which is never committed.

   ```
   node --env-file-if-exists=.env --import tsx tests/evaluation/run-classification.ts --mode live --split dev
   ```

3. **Holdout run**, once, after tuning is finished, with the same model and prompt that will ship. Retryable provider
   errors (rate limit, timeout, 5xx) are retried up to 3 calls per case. If any holdout call still fails that way, the
   gate is NOT RUN (an outage says nothing about the product): keep that run as evidence and rerun the whole holdout.
   Non-retryable failures count as misses.

   ```
   node --env-file-if-exists=.env --import tsx tests/evaluation/run-classification.ts --mode live --split holdout
   ```

   Each run writes `results/<run-id>/run.json` (provenance: model, prompt, schema and policy versions, dataset hash,
   commit, Node, times), `raw.jsonl` (one redacted line per case: evidence, verified spans, reason codes,
   explanation, questions; no provider ids, no key) and `score.json`.

4. **Voice session**: follow `voice/protocol.md`, then score it:

   ```
   node --import tsx tests/evaluation/score-voice.ts tests/evaluation/results/voice-<date>
   ```

5. **Report and checks**:

   ```
   node docs/evidence/dc025/check-dc025.mjs
   ```

## Offline wiring run

`run-classification.ts --mode offline` (the default) runs all 60 cases through the real service and policy with
an extractor that reports no evidence. It proves the wiring and the safe fallback (every case asks for
clarification instead of guessing). It needs no key, calls no provider and can never count as live.
