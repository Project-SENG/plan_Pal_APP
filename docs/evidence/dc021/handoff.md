# DC-021 Handoff: Typed and spoken intent drafts

| Field | Value |
|---|---|
| Ticket | DC-021 |
| Owner | C (Marie) |
| Reviewer | B (Arda) |
| Dependencies | DC-002 (contract: `interpretCommand`, `CommandDraft`, `command_drafts` table, all unchanged), DC-008 (tasks), DC-010 (`resolveDatePhrase`), DC-020 (spoken text arrives as a transcript) |
| Branch / PR | `feature/dc-021-command-drafts`, PR #25, stacked on `feature/dc-020-voice-capture` (both edit the same lines of `app.ts` and `server.ts`); rebased onto DC-020's review fixes |
| Verified commit | see `verification.json` → `commit` |
| Prompt version | **`dc021-intent-2`** (`apps/api/src/modules/commands/intent-schema.ts`) |
| Status | Review round 1 (B at `730984e`) and re-review (B at `6f3cf27`): every point addressed, see **Review fixes** and **Re-review fixes**. The live model has not been run (no funded key); live accuracy is DC-025. |

## Outcome

All supported commands produce an editable action draft, never an immediate change.

`POST /api/v1/commands/interpret` takes typed text, or a DC-020 transcript, and returns a DC-002 `CommandDraft`:
- an intent, with a payload ready for DC-022;
- **or** candidates plus questions, when anything is unclear.

No task, block, plan or classification is ever written. The only rows written are the draft, and the owner's empty profile on first use (see Review fixes, item 12).

## Review fixes (round 1, reviewer B on `730984e`)

| # | Review point | Fix | Proof |
|---|---|---|---|
| 1 | The model did the date arithmetic | The model now copies the user's date words verbatim and is given **no date, time or time zone**. The server resolves them with **DC-010's `resolveDatePhrase`** in the profile time zone. Date words that are not in the user's text are never used. | Fixtures "a model that changes the user's date words is not trusted (a week-wrong "next Monday")", "a model that adds "pm"…", ""next Friday" could mean two dates…", "a numeric date with unknown day/month order…"; prompt test (no year, no "now is"); PostgreSQL test (no date, time zone or ids in any provider call) |
| 1b | Trusting the model's am/pm flag | Removed. The server detects an hour without am/pm in the **user's text** and asks. | Fixtures "a bare hour in the user's text is asked even if the model leaves it out…", "an ambiguous deadline hour…", "ambiguous time (no am/pm)…" |
| 2 | `ambiguities` were ignored | Non-empty ambiguities become questions **and the payload is null** | Fixtures "reviewer example: gym tomorrow at 5pm or 6pm…", "…at 5 or 6…", "a model-reported ambiguity blocks an otherwise complete action", "model ambiguities are added to the server's own questions" |
| 3 | `maxLength` may be rejected in strict mode | `PROVIDER_SCHEMA` (sent to OpenAI) drops length, size and range keywords; `INTERPRETATION_SCHEMA` (server check) keeps all of them | `commands-route.test.ts` › "provider schema": no such keyword anywhere, every object closed and fully required, limits still enforced locally |
| 4 | Local user path in the logs | `collect-evidence.ps1` replaces the repo folder, user folder and user name in every log | the regenerated logs |
| 5 | `param()` but `$WithDatabase` read | `param([switch]$WithDatabase)`; the database steps use `node --env-file-if-exists=.env` like `npm run test:integration` | `collect-evidence.ps1` |
| 6 | `git restore` of other tickets' evidence | dc020 removed from the list; dc001/dc011 restored only if they were clean **before** the run | `collect-evidence.ps1` |
| 7 | Mutation claim cited a hand-written note | Replaced by a **reproducible script**, `mutation-check.mjs`: 15 unit-level and 2 PostgreSQL bugs planted one at a time, the tests run, the file restored. Its output is `mutation-check.log`. | `mutation-check.log` |
| 8 | Rate limit: no per-minute cap, 429 untested | One in flight **and** 10 per owner per rolling minute (per instance) | `commands-route.test.ts` › "rate limits" (3 tests) |
| 9 | Out-of-range duration dropped, bad deadline nulled | Both now give `payload: null` + a question | Fixture "a duration out of range asks and drafts nothing…" |
| 10 | Profile insert vs "nothing else written" | Docs corrected: the empty profile is created on first use, as every DC-007/008 route does (`command_drafts` references it) | `command-interpretation.md` step 6; PostgreSQL newcomer test |
| 11 | No AI-consent check | Listed under **Limitations** (DC-041) | below |
| 12 | `local-time.ts` is a third copy | Kept, listed as debt in Limitations (same behaviour) | below |
| 13 | Evidence script header copied from DC-020 | Rewritten for DC-021 | `collect-evidence.ps1` |
| 14 | Stacking on DC-020 | DC-020 fixes applied and DC-021 rebased. DC-020's "Add as task" no longer writes a task directly (DC-020 follow-up: the transcript stays editable for DC-023's interpret → preview → confirm). | DC-020 PR |

## Re-review fixes (B at `6f3cf27`)

| Point | Fix | Proof |
|---|---|---|
| "at 5:30" was drafted as 05:30 (minutes skipped the check) | One detector, `unclearTime`, for an hour 1–12 without am/pm or a leading zero, in three shapes: `H:MM`/`H.MM` anywhere, after at/by/before/around/about/after/until/till/from/@, and after a day word ("tomorrow 5"). Used on the date words and on the text outside task names. | Fixtures ""at 5:30"…", "a deadline "Friday at 5:30"…", ""12:30" asks afternoon or just after midnight", "a 24-hour time ("17:30") is clear and drafted"; `command-resolve.test.ts` › "clock times without am/pm" (11 unclear and 19 clear cases); mutations "5:30 / 12:30 not treated as unclear" and ""tomorrow 5" not treated as unclear" are caught |
| Title false positives ("at 2 shops", "by 5 people") | The text is scanned **without** the task title, notes and target words | Fixtures "a number in the task title is not a time…" (2); mutation "task titles are scanned" is caught |
| "tomorrow 5", "around 5" asked about the date | Now asked about the time | Fixtures ""tomorrow 5" asks about the time…", ""around 5"…" |
| `timezone_hint` mutation cited but only the 15 unit mutations were in the log | `mutation-check.log` (team machine) has the **18 unit mutations**. The **2 PostgreSQL mutations** were run in the assistant sandbox: `mutation-check-with-database-sandbox.log` (20 of 20 caught), labelled as such. They were not run on the team machine (no local PostgreSQL). | both logs |
| Stack: DC-020 branch behind | `feature/dc-020-voice-capture` fast-forwarded to `0287bf0`, so PR #26 has round 2 and this PR shows only DC-021 commits | PR #26 / #25 commit lists |

Incidental-time fixtures that used "10:00" now use 24-hour times ("15:00", "16:00"), because "10:00" without am/pm is asked under the rule above.

## Deliverables

| Deliverable | Location |
|---|---|
| `commands/interpret` endpoint | `apps/api/src/modules/commands/route.ts` (+ `store.ts`, `config.ts`) |
| Constrained interpreter adapter | `provider.ts`: Responses API, strict JSON schema (`PROVIDER_SCHEMA`), `store:false`, no tools, 20 s, no retries |
| Output schema and **prompt version** | `intent-schema.ts` (`PROMPT_VERSION = 'dc021-intent-2'`), `prompt.ts` |
| Deterministic resolution: owned candidates, ambiguity questions, exact local dates | `resolve.ts` (pure) with DC-010's `resolveDatePhrase`, `local-time.ts` |
| **Intent fixtures** | `tests/fixtures/commands/intent-fixtures.ts`: 46 sentences, with the model output and the expected draft for each |
| Tests | `tests/foundation/command-resolve.test.ts` (63), `tests/foundation/commands-route.test.ts` (16), `tests/integration/commands/interpret.test.ts` (54, PostgreSQL) |
| Mutation check | `docs/evidence/dc021/mutation-check.mjs` (18 unit + 2 PostgreSQL planted bugs) |
| Wiring | `app.ts` (`commands` option, route), `server.ts` (config, off by default), `.env.example` |
| Design and shared decisions | `docs/architecture/command-interpretation.md` |
| Evidence | `docs/evidence/dc021/` |

## Acceptance criteria → evidence

| Acceptance criterion | Verified by |
|---|---|
| Every supported intent fixture produces the correct draft | `command-resolve.test.ts` › "intent fixtures": 46 fixtures, all 8 intents with a payload, each also valid against the DC-002 `CommandDraft` schema. `interpret.test.ts` runs every fixture through the real endpoint and PostgreSQL. Outcome demo: 46/46. |
| Duplicate title asks for a selection | Fixtures "duplicate title asks the user to choose" and "duplicate titles are resolved before anything else is decided": both candidates and a `task` question; candidates capped at 10 |
| Ambiguous time asks a question | A clock time 1–12 without am/pm ("5", "5:30", "12:30", "tomorrow 5", "around 5") in the date words or in the text outside task names; unresolvable date words (`resolveDatePhrase`); model-reported ambiguities; missing time; time in the past; clock-change tests (skipped and repeated local time in America/New_York); invalid date |
| Model-supplied foreign ID rejected | Fixture "model-supplied foreign id is rejected"; for every intent, the foreign id never appears in the draft; on PostgreSQL, **another owner's real task id** is rejected and never stored, and matching only sees the owner's tasks |
| Interpretation writes no tasks or blocks | `interpret.test.ts` › "interpretation wrote nothing but drafts": tasks, blocks, profiles (including `schedule_version`), plan proposals, execution records and classifications are identical after every fixture; one `command_drafts` row per call. `mutation-check-with-database-sandbox.log` › "hidden task write during interpretation (PostgreSQL)": caught (assistant sandbox; not run on the team machine, which has no PostgreSQL). |
| Strict payload schema and expiry | Every draft is validated against `interpretCommand` before it is returned; the stored TTL is exactly 600 s (DC-002 default); model output that isn't exactly the strict schema becomes a question, never a partial action |
| Exact local dates | Dates resolved by the server only (DC-010 rules) in the **profile** time zone; `timezone_hint` is ignored (the PostgreSQL fixtures send `America/New_York` and still get Istanbul instants; mutation "use timezone_hint" is caught in `mutation-check-with-database-sandbox.log`, assistant sandbox only); a day-only deadline is 23:59:59 local |
| Paid only | Off by default (503); Free gets 429 `QUOTA_EXHAUSTED` before any database read or provider call |

## Test commands

```
npm run build
npm run typecheck
npm run lint
npm test
npx vitest run tests/foundation/command-resolve.test.ts --reporter=verbose
npx vitest run tests/foundation/commands-route.test.ts --reporter=verbose
node --import tsx docs/evidence/dc021/outcome-demo.ts
node docs/evidence/dc021/mutation-check.mjs
# PostgreSQL (CI runs it in "npm run test:integration"; locally with a loopback DATABASE_URL in .env):
npm run db:migrate
node --env-file-if-exists=.env node_modules/vitest/vitest.mjs run --config vitest.integration.config.ts tests/integration/commands
node --env-file-if-exists=.env docs/evidence/dc021/mutation-check.mjs --with-database
```

The actual results are in the `*.log` files and `verification.json` (written by `collect-evidence.ps1` on a team machine), and in the GitHub Actions run on PR #25 (PostgreSQL suite). `sandbox-precheck-2026-12-15.md` records the assistant's sandbox runs, labelled as such.

## Shared decisions (to confirm with B)

1. Paid gating: off by default plus `COMMANDS_ALLOWED_OWNERS`, the same as DC-020.
2. The model never sees task ids; the server matches targets against the owner's tasks and discards any other id.
3. schedule ↔ reschedule follows the task's block state, and is visible in the draft's intent.
4. A late block keeps its draft with a `late` question; `late_acknowledged` stays unset until the user agrees (DC-022/DC-023).
5. A day-only deadline means 23:59:59 local.
6. Rate limits are per instance, in memory: one in flight and 10 a minute per owner.
7. Dates follow DC-010: the model copies words, `resolveDatePhrase` decides. A clock time 1–12 without am/pm or a leading zero ("5", "5:30", "12:30", "tomorrow 5", "around 5"), in the date words or in the text outside task names, is always asked; 24-hour times ("09:00", "17:30") are clear.

Full text: `docs/architecture/command-interpretation.md`.

## Limitations

- **The live model has not been run** (no funded key). The fake interpreter replays the fixtures; the live 20/24 target is DC-025. The provider schema has not been tried against the live API; it uses only keywords DC-010's live schema also relies on.
- **No AI-consent check yet.** DC-002 specifies 422 without consent, but consent records arrive with DC-041. Until then the endpoint is off by default and allowlisted.
- **No in-product disclosure yet** for typed commands (DC-023 panel, DC-041 consent).
- **Matching is lexical**: no synonyms. Unknown words produce a question.
- **English only**, and only the date phrases `resolveDatePhrase` understands; anything else is asked.
- **Time helpers:** `commands/local-time.ts` is another copy of the local-time helpers (same behaviour as the planner's). Merging them into one shared module is a follow-up.
- **Rate limits are per instance**; a shared limit belongs with the quota work.
- **Editing and confirming drafts is DC-022; the command panel is DC-023.**

## Handoff fields

| Field | Value |
|---|---|
| What changed | New `commands` module + route; 3 small edits each in `app.ts` and `server.ts`; `.env.example` |
| Contracts changed | No |
| Migration | None (`command_drafts` already exists in 002) |
| New env vars | `COMMANDS_ENABLED` (default off), `COMMANDS_ALLOWED_OWNERS`; uses the existing `OPENAI_API_KEY` and `OPENAI_MODEL_ID` |
| New npm scripts | None |
| CI | No workflow change: the unit tests run in `npm test`, the PostgreSQL test in the existing `npm run test:integration` step |
| Risks | Enabling commands sends the user's command text (not task ids, titles or dates) to the provider for listed owners. Keep it off until DC-041 and DC-056/058. Provider handling is documented in `docs/architecture/command-interpretation.md` › Provider processing. |
| Follow-ups | DC-041 consent check; DC-022 confirm/patch (versions, TTL, idempotency); DC-023 panel; DC-025 live evaluation with these sentences as a seed; one shared time-helper module |
