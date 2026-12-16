# DC-020 sandbox pre-check (2026-12-15)

**What this is:** a pre-check run by the assistant in a Linux sandbox before handing the code over. It is **not** the official evidence. The official logs come from `collect-evidence.ps1` on the real repository, and from CI.

**Base:** main `7f0a2f5` for every file DC-020 changes (`app.ts`, `server.ts`, `config.ts`, `http.ts`, identity, contracts, `.env.example`, `vite.config.ts`, `RoutePage.tsx`, `live-stack.ts`) and the whole web app and e2e folder (taken from `dc020-web.txt`).

**Sandbox environment:**
- Node 22, the repo's pinned packages.
- The web page ran in a minimal stand-in shell, with the real `Parts.tsx`, `ShellContext.tsx` and `session.ts`, a sign-in stub and the real `createApp`.
- Google Chrome headless with `--use-fake-device-for-media-stream`. This is a real audio pipeline fed by Chrome's built-in test tone.

## Results

| Check | Result |
|---|---|
| Server tests, `tests/foundation/transcription.test.ts` | 22 passed |
| Audio and guard tests, `tests/foundation/voice-audio.test.ts` | 12 passed |
| Strict typecheck (API, tests, web voice files with `jsx`, DOM lib, `exactOptionalPropertyTypes`) | 0 errors |
| ESLint on all DC-020 files | 0 problems |
| Outcome demo (real adapter → local provider stand-in over HTTP) | OUTCOME: PASS. 401, 503, 429, 422, 422, 200, 200; provider called exactly 2 times |
| Browser tests (stand-in shell), 11 scenarios | 10 of 10 passed in each of 3 consecutive runs; 11 of 11 after adding the hidden-page scenario |
| **Real app**, `tests/e2e/voice.spec.ts`, 12 tests (real `App`, shell, sign-in flow, your Vite config) | 12 passed in each of 2 consecutive runs |
| **Real stack**, `tests/e2e/voice-live.spec.ts` (built API, PostgreSQL, real adapter → local stand-in) | 1 passed |
| Existing specs alongside (foundation, matrix, profile) + both voice specs | 23 passed together |
| Web typecheck (`apps/web/tsconfig.json`) and production build (`apps/web/vite.config.ts`) | 0 errors; built |
| API typecheck and build | 0 errors; built |
| Production bundle scan (full app: React, router, auth client) | no `OPENAI`, `api.openai.com` or `sk-` key strings |
| Production web bundle scan | No `OPENAI`, `api.openai.com` or `sk-` key strings |

**The 11 browser scenarios:**
1. Fake-device recording. The server received a 16 kHz WAV, about 2.2 s long, with a peak above 1000 (real samples, not silence). Editable text, then "Add as task".
2. No audio in local or session storage, IndexedDB or caches.
3. Only same-origin requests.
4. Cancel ends every track and closes the AudioContext.
5. The 30-second limit stops capture, using the page clock.
6. Permission denied.
7. Missing device, then busy device.
8. A browser without microphone support.
9. Network outage, then a single retry.
10. Provider failure, then discard; Free account (no microphone request); voice switched off.
11. Hiding the page (switching apps or locking the phone) stops capture and sends nothing.

## Mutation checks

Each line is a deliberate break, followed by whether the tests caught it:

| Deliberate break | Caught? |
|---|---|
| Duration cap +1 s | yes |
| Allowlist removed | yes |
| Pre-body eligibility gate removed | yes |
| In-flight limit removed | yes |
| Buffer wipe removed | yes |
| 2000-character text cap removed | yes |
| Two files allowed | yes |
| Enumerable field on the upload object | yes |
| Provider retries turned on | yes |
| 413 → 422 mapping removed | yes |
| Empty allowlist accepted | yes, after a test was added for it |
| `NotAllowedError` mapping removed | yes |
| Wrong WAV header rate | yes |
| `track.stop()` removed (browser test) | yes |
| 30-second timer removed (browser test) | yes |

Two mutations survive, and both are equivalent:
- Removing the separate sample-rate check is still caught by the byte-rate check.
- Removing an early `break` in `joinChunks` gives the same output.

## Not done in the sandbox

- **Live provider and real devices:** these need a funded key and real hardware. See `live-device-checklist.md`.
- **The planner and plan-review specs:** they need `packages/domain/planner`, which the sandbox copy doesn't have. CI runs them.

## Review round 1 (reviewer B on `9def455`), same sandbox

| Check | Result |
|---|---|
| `tests/foundation/voice-recorder.test.ts` (new: cancel at each await, Stop twice, Stop after the limit, encoding failure) | 7 passed |
| `tests/foundation/transcription.test.ts` (+ wrong Content-Type → 422) | 23 passed |
| Full unit suite in the sandbox | 465 passed (457 before + 8 new) |
| `tests/e2e/voice.spec.ts` (15: 3 new, the timing test changed) | 15 passed; then **45 of 45** with `--fully-parallel --workers=8 --repeat-each=3` on a 2-core machine |
| `voice-live.spec.ts` against PostgreSQL (built API) | 1 passed, see `voice-live-sandbox.log` |
| Voice + live + foundation + matrix + profile e2e together | 26 passed |
| Web typecheck, web build, API typecheck, ESLint, strict typecheck of the new tests | 0 errors |

**Do the new tests catch the bugs?**
- With the old `recorder.ts`, `VoicePage.tsx`, `api.ts` and `session.ts`, all 4 new or changed e2e checks fail: leaving during the prompt, Cancel while waiting, the disclosure, and Cancel during upload. With only the page and request changes reverted, the upload-abort test fails on its own.
- Each recorder fix removed on its own:

| Fix removed | Tests that fail |
|---|---|
| no check after getUserMedia | 1 |
| no check after resume | 1 |
| `stop()` not guarded | 3 |
| release not in `finally` | 1 |
| the abandoned-start release condition | 1 |
| unguarded encoding at the limit | 1 |

**Not done in the sandbox:**
- the PowerShell evidence script, which has no PowerShell here: its path redaction and restore logic are verified on the team machine run (search the logs for the user name);
- `planner*.spec.ts` / `plan-review*.spec.ts`, which need packages the sandbox doesn't have: they run on the team machine and in CI.

## Review round 2 (stacking note in B's DC-021 review): the voice page stops at the transcript

"Add as task" posted the transcript straight to `/api/v1/tasks`, which skipped the Section 6 pipeline (interpret → preview → confirm). It was removed; the page offers **Copy text** and **Add task by typing**.

| Check | Result |
|---|---|
| Unit: `voice-audio.test.ts` (new guard: no `/api/v1/tasks` and no "Add as task" in the voice code), `voice-recorder.test.ts`, `transcription.test.ts` | 12 + 7 + 23 = 42 passed |
| `voice.spec.ts` + `voice-live.spec.ts` + foundation/profile/matrix e2e | 26 passed |
| `voice.spec.ts` with `--fully-parallel --workers=8 --repeat-each=2` | 30 of 30 |
| `voice-live.spec.ts` on PostgreSQL: editable text, **no task row** | 1 passed (`voice-live-sandbox.log`) |
| Web typecheck, ESLint | 0 errors |

