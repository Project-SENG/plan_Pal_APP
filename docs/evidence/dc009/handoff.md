# DC-009 Handoff: Classification / evidence adapter

| Field | Value |
|---|---|
| Ticket | DC-009 / SCRUM-15 |
| Owner | C (Marie) |
| Reviewer | B |
| Dependencies | DC-002 (contracts), DC-007 (profile/context), DC-008 (tasks) |
| Downstream | DC-010 (Eisenhower classifier) consumes the evidence |
| Branch | `feature/dc-009-classification-adapter` |
| Verified commit | see `verification.json` → `commit` |
| Status | Ready for review. All review findings addressed (3 rounds). |

## Outcome
Task text and user context produce **schema-valid, traceable evidence without fabricated goals or deadlines**:

- The result's `evidence` is exactly the DC-002 `#/$defs/Evidence` contract, validated in tests against `packages/contracts/schemas/contracts.schema.json`.
- Every evidence value is backed by a verified quote from the task (`title`, `notes` or `consequence`), with field and character offsets in `trace`.
- Goal IDs must be the user's own **active** goals, and the quote must actually support the goal.
- Dates are resolved in code in the user's timezone. Unclear, negated or other-person dates become clarification questions instead of a deadline.
- The adapter makes **no domain writes** and gives the model **no tools**. Provider failures return an explicit status.
- **No quadrant** is assigned here. DC-010 owns the deterministic policy.

## Deliverables

| Deliverable | Location |
|---|---|
| Server-only classification/evidence adapter | `apps/api/src/modules/classification/` (`adapter.ts`, `provider.ts`, `verify.ts`, `support.ts`, `flags.ts`, `relations.ts`, `dates.ts`, `durations.ts`, `quotes.ts`, `contract.ts`, `index.ts`) |
| Prompt and schema versions | `prompt.ts`, `schema.ts`, `versions.ts`. Current versions are in `verification.json` (`prompt_version`, `schema_version`) |
| Fixture tests | `tests/integration/classification/` (8 files) |
| Live provider evaluation | `tests/evaluation/classification/live.test.ts` (runs only with `OPENAI_API_KEY` + `CLASSIFIER_MODEL`) |
| Design documentation | `docs/architecture/classification.md` |
| Evidence | `docs/evidence/dc009/` (this folder) |

## Acceptance criteria → evidence

| Acceptance criterion | Verified by |
|---|---|
| Supported goal matches cite existing IDs | `acceptance.test.ts` › AC1; `contract.test.ts` |
| Invented goal IDs and unsupported evidence are rejected | `acceptance.test.ts` › AC2; `review-findings.test.ts`; `re-review-findings.test.ts`; `follow-up-findings.test.ts` |
| Ambiguous dates return questions | `acceptance.test.ts` › AC3; `dates.test.ts`; deadline cases in the review suites |
| Prompt-injection input cannot trigger execution | `acceptance.test.ts` › AC4 (no tools in the request, delimiter spoofing neutralised, injected goal ID rejected, no DB/repository imports) |
| Provider failure returns explicit status | `acceptance.test.ts` › AC5; `provider-and-schema.test.ts` (timeout, refusal, incomplete, HTTP errors, malformed output) |

## Verification
All logs in this folder are real command output produced by `collect-evidence.ps1`.

| Check | Command | Log |
|---|---|---|
| Clean install | `npm ci --no-fund` | `install.log` |
| Typecheck | `npm run typecheck` | `typecheck.log` |
| Lint | `npm run lint` | `lint.log` |
| Full test suite | `npm test` | `tests.log` |
| DC-009 tests | `npx vitest run tests/integration/classification --reporter=verbose` | `classification-tests.log` |
| Review cases | `npx vitest run tests/integration/classification -t reported.case --reporter=verbose` | `review-cases.log` |
| Live provider | `npx vitest run tests/evaluation/classification --reporter=verbose` | `live-evaluation.log` |
| Outcome demonstration | scripted-provider demo (`node --import tsx dc009-demo.mts`) | `outcome-demonstration.log` |

Results at the last local run before this handoff: **208 DC-009 tests passed, 0 failed. Full suite 242 passed, 3 skipped (live provider), 0 failed.** Typecheck and lint were clean. The authoritative numbers for the verified commit are in `verification.json`.

To reproduce:
```powershell
powershell -ExecutionPolicy Bypass -File docs/evidence/dc009/collect-evidence.ps1
```

## Outcome demonstration
`outcome-demonstration.log` shows the adapter on controlled provider output:

1. A normal task: goal matched, `critical_obligation = true` with a quote, `deadline_candidate` as a UTC instant, and a duration of 120 minutes.
2. "Cancel my marathon registration": the goal match is rejected.
3. "The vendor must pay by Friday": no deadline, and a clarification question is asked.
4. "Pick a wallpaper": `critical_obligation` stays `null`.
5. "The office closes Friday, but send the build next week": no deadline, and two questions are asked.

## Review history
All findings and their regression tests are listed in [`review-fix-verification-2026-12-03.md`](review-fix-verification-2026-12-03.md).

| Round | Reviewed commit | Findings | Fixed in |
|---|---|---|---|
| 1 | `526965f` | DC-002 Evidence shape; unrelated goal evidence; deadline tied to another event | `3c3c164` |
| 2 | `3c3c164` | Contradicting goal match; another actor's deadline; unsupported critical obligation | `ab5f1fa` |
| 3 | `ab5f1fa` | Negated deadline; negated/optional obligation evidence | commit recorded in `verification.json` |

## Configuration

| Variable | Required | Purpose |
|---|---|---|
| `OPENAI_API_KEY` | yes (server only) | Responses API key |
| `CLASSIFIER_MODEL` | yes | Model id. There is deliberately no default |
| `CLASSIFIER_TIMEOUT_MS` | no (default 20000) | Provider timeout |
| `CLASSIFIER_MAX_OUTPUT_TOKENS` | no (default 1500) | Output cap |

## Interface for downstream (DC-010)
```ts
import { classifyEvidence, contextFromProfile, taskFromContract } from "apps/api/src/modules/classification";

const result = await classifyEvidence(
  { task: taskFromContract(task), context: contextFromProfile(profile), now: new Date() },
  { provider, config },
);
// result.status: "ok" | "needs_clarification" | "refused" | "timeout" | "incomplete"
//                | "malformed_output" | "provider_error" | "invalid_input"
// result.evidence  → DC-002 Evidence (success only)
// result.questions → clarification questions (also in evidence.ambiguities)
// result.error.contractCode → DC-002 ErrorEnvelope code (failure only)
// result.meta.taskVersion / contextVersion → drop the result if the task changed meanwhile
```
Entitlement and funding are checked upstream by DC-008 before a classification job exists. The caller persists the result.

## Shared decisions to confirm
1. A deadline without a time means **23:59:59 local time on that day**, stored in UTC.
2. The flag definitions (`critical_obligation`, `explicit_low_impact`, `time_sensitive_consequence`) in `prompt.ts` and `flags.ts` should be aligned with the Section 4 wording.
3. Goal support is lexical and conservative (≥2 shared meaningful words). Some real links are missed (e.g. "Spanish lesson" vs "Learn Spanish"), and goal descriptions help.
4. Responsibilities are model context only. The contract has no responsibility match.
5. Numeric dates like `03/04` always produce a question unless a `dateOrder` preference is added.
6. Skipped context means no active goals and no responsibilities.
7. Should `apps/workers` call this module? If so, it may need to move to a shared package.

## Limitations
- Date, duration, negation and flag wording are **English only**. Anything else becomes a question or `null`, never a guess.
- The deadline relationship and negation handling use clause and keyword rules, so unusual phrasing may produce an extra question, but not a wrong deadline.
- The live provider run is **pending an API key**. The fixture tests use controlled provider output.
- The adapter doesn't retry. The job runner decides, using `error.retryable`.
- `npm run db:migrate` (part of `verify:part-a`) needs a local `DATABASE_URL`. DC-009 makes no database changes.
- `npm ci` reports existing audit warnings from the lockfile. DC-009 didn't introduce them.
