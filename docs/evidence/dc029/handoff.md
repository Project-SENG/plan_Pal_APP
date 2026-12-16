# DC-029 — Privacy, provider limits and access hardening

This ticket follows Plan Pal Execution Blueprint Sections 3–8 and the Section 12 reliability gate. Group B implements it and Group A reviews it. The goal is the same protection for sensitive data and provider resources on every input path.

The repository is plan_Pal_APP on `arda-dc-029`, based on `72230c5606b6ffc6c941887bf0f04463e58dcace` (DC-022/DC-023 merged). [Verification](verification.json) lists the tested commit (`f0a57530baf6a21a3c52586af11b6cd1614f8546`), the changed paths, the commands, the logs and the results. The ticket builds on DC-003 identity, DC-009 provider boundaries, DC-020 voice, DC-021 commands and DC-022 confirmation. Nothing changes in the DC-002 contract, the migrations, the dependencies, the web UI or the visual tokens. Operational notes are in [docs/runbooks/privacy-and-provider-limits.md](../../runbooks/privacy-and-provider-limits.md).

## Behavior

- **Size limits.** JSON and `text/plain` bodies are capped at 64 KiB. Before, the cap was Fastify's 1 MiB default. The cap is set on those two parsers. Even with every character escaped, the largest contract-valid body is about 31 KB. The voice route keeps its own 1 MiB + 16 KiB streaming limit and the 30 s WAV check. Command text stays at 1–2000 characters.
- **Per-owner limits.** Voice allows 1 request in flight, 6 a minute and 300 a day. Commands allow 1 in flight, 10 a minute and 500 a day. All windows are rolling. Over the limit, the API answers 429 `RATE_LIMITED` with `Retry-After`. Free or unfunded owners still get 429 `QUOTA_EXHAUSTED` before the body is read. Only admitted requests count. `OwnerThrottle` also bounds memory; the earlier per-minute map grew forever. Startup reads overrides from `TRANSCRIPTIONS_PER_MINUTE/_PER_DAY` and `COMMANDS_PER_MINUTE/_PER_DAY`. A bad value names the variable only.
- **Timeouts and bounded retries.** Each provider call has one 20 s deadline. Command interpretation retries at most once. It retries only after a dropped connection or a 502/503/504, only after 250 ms, and only if at least 2 s remain. The retry gets the time that is left. Voice makes exactly one attempt (see shared decisions). A timeout, a 500, a provider 429, a refusal and any output are never retried.
- **Redacted logs.** `API_ACCESS_LOG` is `on` by default. The API writes one JSON line per response, with these fields only: `at`, `request_id`, `method`, route template, `status`, `ms`, `error_code` and `error_type` (the error class name). The line never includes bodies, URLs or queries, tokens, transcripts, audio or provider/database error messages. The framework logger stays off.
- **Auth expiry and resource IDs.** The tests confirm this DC-003 behavior; only the depth fix below changed it. Tokens are verified on every request, so a token that expires during a session stops working at once. An expired, revoked, forged or `alg: none` token gets 401 with no write. An auth outage gets 503 with no write. A foreign ID gets the same 404 as an ID that does not exist. This holds on every DC-002 `{id}` route, for upper-case and percent-encoded IDs, and for IDs in bodies or queries.
- **Secret scan.** `npm run security:scan` runs after build, locally and in CI. It scans the built bundle, the browser sources and every tracked file. Findings give file, line and rule only.

## Hole found and fixed

A body of about 25 KB nested 5000 levels deep made the DC-003 recursive ownership scan overflow the stack. That body was under every size limit, and the API answered 500 `INTERNAL_ERROR`. The boundary now uses a non-recursive check to reject input deeper than 32 levels with 422, before the recursive scans run. For a regression check, the check was disabled temporarily: the new test failed with `expected 500 to be 422`. The code was then restored before verification.

## Acceptance mapping

| Acceptance | Proof |
|---|---|
| Oversized upload rejected | Foundation tests: an upload over 1 MiB is 422 and the provider is not called. A 30 s WAV is still accepted. JSON and text over 64 KiB get 422. Text over 2000 characters gets 422. |
| Quota yields 429 | Foundation tests: per-minute and per-day 429 `RATE_LIMITED` with an exact `Retry-After`, for both voice and commands. Owners are isolated, and invalid requests do not count. The DC-020/DC-021 tests still cover 429 `QUOTA_EXHAUSTED` for Free. |
| Provider outage does not block manual CRUD | DB suite test 1: one interpretation hangs and voice is down. Meanwhile profile, task create/edit/delete, priority, availability, schedule, plan and list calls all succeed. The hung call ends with 503 after exactly 2 attempts and no draft row. |
| No raw task/audio/transcript in normal logs | In-process test with a pg-style error that quotes values. DB suite test 4: the **built** process runs with loopback Supabase/OpenAI stand-ins. stdout and stderr hold no marker text from title, notes, search, command, transcript or audio, and no token or key. |
| Auth bypass tests fail safe | DB suite test 3 covers expired, expiring-during-session, revoked, forged, `alg: none` and auth outage, with nothing written. DB suite test 2 covers the foreign-ID sweep. Foundation covers the depth fix. |

PostgreSQL proofs ([verbose log](logs/test-security-db.log)), on a disposable database that the suite creates and drops:

| Test | Proof |
|---|---|
| 1 | Manual work proceeds during a hung or failing provider. Bounded retry: 2 calls, then 503, no draft. |
| 2 | 16 `{id}` operations × 3 ID forms. Each foreign-ID response equals the missing-ID response (404). Body and query references also give 404. Owner A's rows are unchanged. |
| 3 | The real `SupabaseIdentity` with a loopback Supabase. Only the two valid posts create rows. |
| 4 | Built API process: no private content in the output; the access lines are present. A transient 503 from the OpenAI stand-in is retried once. Voice calls the stand-in once. |
| 5 | A bad `API_ACCESS_LOG` or limit value stops startup. The error names the variable, not the value. |

## Shared decisions for review

- **Voice is not retried.** Section 12 asks for bounded retries. The DC-020 voice page promises: "Your recording is sent once to OpenAI". A retry could send the audio twice, so voice keeps one attempt (`LIMITS.transcriptionMaxAttempts = 1`). Retrying voice needs that product text changed first, which is a PO/A decision.
- **Per-owner numbers are reliability limits, not paid quotas.** 6/300 for voice and 10/500 for commands are DC-029 defaults that can be overridden. Section 20 requires funded quotas to come from approved unit economics, and DC-065 builds them with an atomic ledger shared across replicas. These limits are per API instance: N replicas allow N times the limit.
- **The daily limit uses `RATE_LIMITED`, not `QUOTA_EXHAUSTED`.** `QUOTA_EXHAUSTED` keeps its DC-020/DC-021 meaning: not entitled or funded. `Retry-After` is a standard HTTP header, and the DC-002 body envelope is unchanged.
- **The body cap is set on the JSON and text parsers, not with Fastify's global `bodyLimit`.** An existing DC-020 test requires the literal `Fastify({ logger: false })`. That test was not edited.
- **The access log is on by default.** Earlier tickets said "nothing is logged". This ticket adds metadata-only lines, which the DC-031 trace-ID checks need. `API_ACCESS_LOG=off` turns them off. Docs for DC-020 and DC-021 were updated to match.

## Limitations

- No live provider was called. Retries, the transcription and the interpretation were run against loopback stand-ins only. The built-process test sets `OPENAI_BASE_URL` to loopback.
- The limits are in memory per instance (see above). DC-030 must set `API_ACCESS_LOG` and the limit variables in the deployment.
- E2E was not run. No web code changed. This branch's runner hardcodes port 5173, and another worktree was running in parallel.
- The scan looks for known credential shapes and the values set in this environment. It cannot prove that no credential exists anywhere. Rotation steps are documented, but no real key was rotated.
- The DC-009 classification adapter is not yet wired to an API route or job, so it gets no per-owner limit here. Its job runner (later ticket) must use `OwnerThrottle` and `withBoundedRetry`.
