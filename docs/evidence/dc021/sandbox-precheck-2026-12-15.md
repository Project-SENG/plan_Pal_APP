# DC-021 sandbox pre-check (2026-12-15)

**What this is:** a pre-check run by the assistant in a Linux sandbox before handing over the code. It is **not** the official evidence. The official logs come from `collect-evidence.ps1` on the real repository, and from CI.

**Sandbox environment:**
- Node 22, the repo's pinned packages.
- An embedded PostgreSQL with migrations 001–003 (`command_drafts`, `tasks`, `schedule_blocks` and `user_profiles` come from 002 and are unchanged).
- A fake interpreter that replays the intent fixtures, and a fixed clock: Wed 16 Dec 2026, 13:00 Europe/Istanbul.

## Results

| Check | Result |
|---|---|
| `tests/foundation/command-resolve.test.ts` (fixtures, safety, clock changes, schema, prompt) | 38 passed |
| `tests/foundation/commands-route.test.ts` (gating order, validation, adapter, config) | 10 passed |
| `tests/integration/commands/interpret.test.ts` on PostgreSQL | 34 passed |
| DC-020 tests alongside (`transcription.test.ts`) | 22 passed |
| Outcome demo | 26 sentences, 0 mismatches, OUTCOME: PASS |
| Strict typecheck (API, tests, fixtures, demo) and ESLint | 0 errors, 0 problems |

## Mutation checks

Each line is a deliberate break, followed by whether the tests caught it:

| Deliberate break | Caught? |
|---|---|
| Take the first of several matches instead of asking | yes (3 unit tests) |
| Trust the model's task id | yes (3 unit + 2 PostgreSQL tests) |
| Ignore unclear AM/PM | yes |
| Day-only deadline at 00:00 instead of 23:59:59 | yes |
| Allow a start time in the past | yes |
| Read the database before the Free/quota check | yes |
| Use `timezone_hint` instead of the profile time zone | yes (9 PostgreSQL tests) |
| `store: true` on the provider call | yes |
| Skip the clock-change gap check | yes |
| Hidden task write during interpretation (`version + 1`) | yes ("wrote nothing but drafts" and 2 more) |

A first version of the hidden-write break (`SET version = version`) wrote identical values. That changes no data, so no test can see it; it was replaced by the real write above.

## Not done in the sandbox

- **The live OpenAI call:** this needs a funded key. The request shape is unit-tested (strict schema, no tools, `store:false`, no retries).
- **The full repo suite on current main:** done by `collect-evidence.ps1` and CI.

## After rebasing onto DC-020 review round 1 (same sandbox)

| Check | Result |
|---|---|
| Full unit suite (DC-020 fixes + DC-021) | 513 passed (505 + DC-020's 8 new) |
| `tests/integration/commands` on PostgreSQL | 34 passed |
| Outcome demo | 26 sentences, 0 mismatches, PASS |
| `voice.spec.ts` + `voice-live.spec.ts` on the combined API (DC-021 route registered) | 16 passed |
| `git rebase` of the two DC-021 commits onto the fixed DC-020 branch (simulated with real git) | no conflicts |

## Review round 1 (B on PR #25 at `730984e`), same sandbox

| Check | Result |
|---|---|
| `command-resolve.test.ts` (38 fixtures: dates resolved by DC-010's `resolveDatePhrase`, model ambiguities, bare hour in the text, model-changed date words) | 51 passed |
| `commands-route.test.ts` (+ provider schema without strict-mode-sensitive keywords, in-flight and per-minute 429) | 16 passed |
| `tests/integration/commands` on PostgreSQL | 46 passed |
| Full unit suite (DC-020 rounds 1 and 2 + DC-021) | 532 passed |
| `mutation-check.mjs --with-database` (reproducible; replaces the hand-written list above) | 17 planted, 17 caught, files restored |
| Outcome demo | 38 sentences, 0 mismatches, PASS |
| `voice.spec.ts` + `voice-live.spec.ts` on the combined API | 16 passed |
| API and web typecheck, ESLint | 0 errors |

The mutation table earlier in this note was hand-written. From this round on, the mutation evidence is `mutation-check.log`, written by `mutation-check.mjs` on the team's machine. Anyone can re-run it.

## Re-review (B at `6f3cf27`), same sandbox

| Check | Result |
|---|---|
| `command-resolve.test.ts` (46 fixtures; "5:30", "12:30", "tomorrow 5", "around 5", "17:30", numbers inside titles; the `unclearTime` table) | 63 passed |
| `commands-route.test.ts` | 16 passed |
| `tests/integration/commands` on PostgreSQL | 54 passed |
| `mutation-check.mjs --with-database` | 20 planted, 20 caught, files restored (`mutation-check-with-database-sandbox.log`) |
| Outcome demo | 46 sentences, 0 mismatches, PASS |

