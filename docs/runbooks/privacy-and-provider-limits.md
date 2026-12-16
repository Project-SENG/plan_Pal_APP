# DC-029 privacy, provider limits and access hardening

This runbook covers the operational side of DC-029. It lists every limit the API enforces and what the API logs. It also says what each provider receives, and how to rotate credentials. The code lives in `apps/api/src/security/`. The tests are `tests/foundation/security-hardening.test.ts`, `tests/foundation/secret-scan.test.ts` and `tests/security-db/hardening.test.mjs`.

## Limits

| Limit | Value | Where | Response when exceeded |
|---|---|---|---|
| JSON request body | 64 KiB (`LIMITS.jsonBodyBytes`) | Fastify `bodyLimit`, every route except voice upload | 422 `VALIDATION_ERROR` "The upload is too large." |
| JSON nesting depth | 32 levels (`MAX_INPUT_DEPTH`) | DC-003 boundary, before the ownership scans | 422 `VALIDATION_ERROR` |
| Voice upload | 1 MiB + 16 KiB, checked while the body streams in | DC-020 multipart parser | 422 "The upload is too large." |
| Recording | 16 kHz mono PCM16 WAV, 0.25–30 s measured from the bytes | DC-020 `checkWav` | 422 |
| Command text | 1–2000 characters | DC-002 `CommandInterpret` | 422 |
| Transcript | ≤ 2000 characters, never truncated | DC-020 | 503 |
| Task fields | title 1–120, notes ≤ 2000, consequence ≤ 500 | DC-002 schemas | 422 |
| Provider timeout | 20 s for the whole call, retries included | `withBoundedRetry` | 503 `PROVIDER_UNAVAILABLE` |
| Retries, commands | at most 1, only after a dropped connection or 502/503/504, after 250 ms, only if ≥ 2 s of the 20 s remain | `withBoundedRetry` | 503 after the second failure |
| Retries, voice | none: one attempt per recording | `LIMITS.transcriptionMaxAttempts = 1` | 503 |
| Voice per owner | 1 in flight, 6 per rolling minute, 300 per rolling 24 h | `OwnerThrottle` | 429 `RATE_LIMITED` + `Retry-After` |
| Commands per owner | 1 in flight, 10 per rolling minute, 500 per rolling 24 h | `OwnerThrottle` | 429 `RATE_LIMITED` + `Retry-After` |
| Free / unfunded owner | no voice or AI commands | DC-020/DC-021 allowlist, checked before the body is read | 429 `QUOTA_EXHAUSTED` |
| Bearer header | ≤ 16 KiB | DC-003 | 401 |

These rules decide what counts toward a limit:
- Only requests that pass validation and reach the provider step count toward the per-owner limits.
- Invalid, refused and rate-limited requests use nothing up.
- `Retry-After` gives the seconds until the oldest counted request leaves its window.

Override the per-owner numbers with these variables: `TRANSCRIPTIONS_PER_MINUTE` (1–60), `TRANSCRIPTIONS_PER_DAY`, `COMMANDS_PER_MINUTE` (1–120) and `COMMANDS_PER_DAY` (1–100 000). Each daily value must be at least its per-minute value. A bad value stops startup, and the error names the variable but not its value.

**These per-owner limits are reliability and abuse limits, not paid quotas.** They apply equally to every funded owner. They are counted in memory **per API instance**, so with N replicas an owner can reach N times the limit. Funded quotas come from approved unit economics and use an atomic ledger shared by all replicas. They also need visible reset times. All of that is DC-065, and the single-instance limit stays a known limitation until then.

### Why voice is not retried

Section 12 asks for "bounded retries". The DC-020 voice page tells people: "Your recording is sent once to OpenAI". A retry after a dropped connection could send the same audio a second time, so voice keeps exactly one attempt. People can still record again or type instead. Retrying voice needs that page text changed first, which is a product decision. This is recorded as a shared decision in `docs/evidence/dc029/handoff.md`.

Commands get one retry. The text goes with `store: false` and no tools, and nothing is written until a draft is stored. A retry therefore cannot create two drafts or two writes.

## Provider outage

AI and voice are add-ons. While a provider is down or slow, every manual route keeps working: profile, tasks, priority, availability, schedule, plans and plan apply. A hung interpretation holds only that owner's single interpretation slot. It does not hold a database transaction or anything a manual route needs, and the 20 s deadline ends it. The DB suite proves this by running manual CRUD while an interpretation hangs and voice is down.

## Logs

The API has no framework logger. A framework logger would write URLs, and `GET /tasks?q=` carries search text. `API_ACCESS_LOG` is `on` by default. With it on, the API writes one JSON line per response to stdout, with only these fields:

```json
{"at":"2026-12-16T10:00:00.000Z","request_id":"req-1","method":"POST","route":"/api/v1/tasks","status":201,"ms":12}
```

Some error responses also carry `error_code` (for example `INTERNAL_ERROR`) and `error_type` (the error class name, such as `DatabaseError`). `request_id` is the same `requestId` the client receives in an error body. Use it to connect a user's report to the log line.

The log never holds these:
- request or response bodies;
- task titles, notes or consequences;
- search text, query strings or the requested URL (only the route template, such as `/api/v1/tasks/:id`);
- command text, transcripts or audio;
- `Authorization` headers or tokens;
- provider or database error messages. A PostgreSQL error message can quote the row values that caused it.

Other process output is fixed text only: "Plan Pal API started.", the configuration error that names variables, and the generic background database message. Set `API_ACCESS_LOG=off` to turn the access log off. Any other value stops startup.

Two tests check this. An in-process test sends private marker text through tasks, search, commands, voice, a pg-style failing database, a bad token and an unknown route. It then checks the log lines. The DB suite starts the **built** API process with loopback Supabase and OpenAI stand-ins. It sends the same kinds of content and checks that stdout and stderr hold none of it.

## Authentication and resource IDs

Each `/api/v1` request is verified again with no caching. The checks are:
- the token's signature against the project's JWKS (ES256/RS256 only);
- issuer, audience, role and `exp`, with no clock tolerance;
- the account (confirmed email, not anonymous, not banned);
- `planpal_session_active`, so a signed-out session fails even before `exp`.

An expired, revoked, forged or `alg: none` token gets 401 with no write. If Supabase cannot be reached, the API answers 503 and writes nothing.

Resource IDs come from the path, the body or the query. Each one is checked against the verified owner before the handler runs. The command-confirm transaction checks its own draft ID. A foreign ID gets the same 404 `NOT_FOUND` as an ID that does not exist. This holds for upper-case and percent-encoded IDs too. The DB suite checks every DC-002 `{id}` operation this way.

## What each provider receives

| Provider | Receives | Does not receive | Retention setting |
|---|---|---|---|
| OpenAI `POST /v1/audio/transcriptions` | one WAV ≤ 30 s, the model ID | account ID, email, tasks | not stored by Plan Pal; see `docs/architecture/voice-transcription.md` for OpenAI's published terms |
| OpenAI Responses (commands) | fixed instructions, the command text, a strict schema | task IDs, other owners' data, tools | `store: false`; drafts expire after 10 min |
| OpenAI Responses (classification, DC-009) | the owner-scoped task and context snapshot | other owners' data, tools | `store: false` |
| Supabase Auth | the user's own token, the publishable key | task data | managed by Supabase |

Only the API server calls a provider. The browser only ever talks to Plan Pal's API. `OPENAI_BASE_URL` redirects provider calls, and deployments must not set it. Only tests set it, to point at a loopback stand-in.

## Secrets and rotation

Server-only values: `OPENAI_API_KEY`, `DATABASE_URL`, `POSTGRES_PASSWORD` and any Supabase secret or service-role key. Plan Pal does not use a service-role key; keep it that way. Also server-only: `TRANSCRIPTION_ALLOWED_OWNERS` and `COMMANDS_ALLOWED_OWNERS`. Never give any of them a `VITE_` prefix. `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` are public by design.

Run `npm run security:scan` after `npm run build`. CI runs it too. It scans the built web bundle (`apps/web/dist`) and the browser sources. It looks for credentials, server-only variable names, database URLs that carry a password, and the actual values of server-only variables found in the environment or in `.env`. It also scans every git-tracked file for high-confidence credentials: private keys, OpenAI, GitHub and AWS keys, Supabase secret keys, and JWTs with a role other than `anon`. Findings show file, line and rule only, never the matched text. The scan exits 1 on any finding and 2 if the bundle has not been built.

Rotation, done by the credential owner (credentials never appear in handoff files):

1. **OpenAI API key.** Create a new key in the team's OpenAI project and set it as `OPENAI_API_KEY` in the deployment's secret store. Restart or redeploy the API, then check that a command works. Then revoke the old key in the OpenAI dashboard and check its usage page for unexpected traffic.
2. **Database password.** Create the new password in PostgreSQL with `ALTER ROLE ... PASSWORD`. Update `DATABASE_URL` in the secret store, restart, and confirm `/health/ready` returns 200. Then end any session still using the old password.
3. **Supabase JWT signing key.** Add a standby key in the Supabase dashboard and rotate to it. The API reads the JWKS on demand, so no API change is needed. Revoke the old key only after the longest access-token lifetime has passed. Tokens signed with the old key then stop working.
4. **Supabase publishable key.** Create the new key, update `SUPABASE_PUBLISHABLE_KEY` (API) and `VITE_SUPABASE_PUBLISHABLE_KEY` (web), rebuild the web app and redeploy both. Then disable the old key.
5. **Leaked secret.** Revoke it first, then rotate as above. Run `npm run security:scan` and check the provider's usage and audit logs. If the secret was committed, treat the git history as exposed: rotating the secret is the fix, and rewriting history is not.

## Commands

```powershell
npm run build
npm run security:scan
npm test                    # includes the DC-029 foundation tests
npm run test:security:db    # disposable PostgreSQL database, built API process
```
