# Voice capture and transcription (DC-020)

**Outcome:** a person on a supported desktop or mobile browser records up to 30 seconds of speech, the server turns it into text once, and the person can edit the text. The page stops there: acting on the text (interpret → preview → confirm, Section 6) is the command panel's job (DC-021, DC-022, DC-023).

## Flow

1. **Readiness check, without the microphone.** The voice page sends an upload with no recording. The server answers with the first rule that fails:
   - `503 PROVIDER_UNAVAILABLE`: voice is switched off.
   - `429 QUOTA_EXHAUSTED`: this account has no funded voice, so the page shows the paid empty state.
   - `422 VALIDATION_ERROR` ("attach one recording"): ready.

   Free accounts are never asked for microphone permission.
2. **Capture** (`apps/web/src/features/voice/recorder.ts`).
   - Uses `getUserMedia`, then an `AudioContext`, then an `AudioWorklet` (with a `ScriptProcessor` fallback for older Safari).
   - Samples are kept in memory only.
   - A visible "Recording" indicator and a `0:12 / 0:30` timer are shown.
   - **Stop** encodes the WAV. **Cancel**, leaving or hiding the page (switching apps, locking the phone), losing the device or reaching 30 seconds all stop every track, close the AudioContext and zero the sample buffers.
3. **Encoding** (`audio.ts`). The page downsamples to 16 kHz and encodes a 16-bit PCM mono WAV, about 32 KB per second and 960,044 bytes at 30 seconds.
4. **Upload.** The WAV goes in `multipart/form-data`, field `audio`, to `POST /api/v1/transcriptions` with the account's Bearer token.
   - On a network failure the recording is kept **in page memory only**, so the person can **Retry** or **Discard** it.
5. **Server** (`apps/api/src/modules/transcription/`), in this order:

   | # | Check | On failure |
   |---|---|---|
   | 1 | Identity (DC-003 hook) | 401 |
   | 2 | Voice enabled | 503 `PROVIDER_UNAVAILABLE` |
   | 3 | Owner allowed | 429 `QUOTA_EXHAUSTED` |
   | 4 | Body ≤ 1 MiB + 16 KiB (checked while streaming) | 422 `VALIDATION_ERROR` |
   | 5 | Exactly one `audio` part, `audio/wav` | 422 |
   | 6 | Valid WAV: RIFF/WAVE, PCM, mono, 16 kHz, 16-bit, consistent chunk sizes, **real duration 0.25–30 s measured from the bytes** | 422 |
   | 7 | One transcription in flight per owner; DC-029: at most 6 a minute and 300 a day per owner (`TRANSCRIPTIONS_PER_MINUTE`/`_PER_DAY`) | 429 `RATE_LIMITED` (+ `Retry-After` for the rolling limits) |
   | 8 | Provider call: 20-second timeout, no retries | 503 `PROVIDER_UNAVAILABLE` |
   | 9 | Text ≤ 2000 characters (DC-002), never truncated silently | 503 |

   - Checks 2 and 3 run in `preParsing`, **before the body is read**, so the server never buffers audio for Free accounts or while voice is off.
   - The response is validated against the DC-002 `transcribe` operation.
6. **Text.** The transcript is shown in an editable box with **Copy text** and **Add task by typing** (the manual form). Nothing is saved and no task is created from this page; a unit test checks that the voice code never calls `/api/v1/tasks`.

## Where it lives

- **Page:** `/voice` (route `voice`, already defined by DC-006), dispatched from `RoutePage.tsx`. It has a page heading like the other pages, because the shell moves focus to the `h1` on navigation, and a signed-out state.
- **Entry point:** the route has no navigation link yet (DC-006 defined it without one). Adding a link to the sidebar, or a microphone button in the Add task drawer, is a shell change for its owner; see shared decision 6.

## Supported media type

**Only `audio/wav`, 16-bit PCM, mono, 16,000 Hz.** Why:
- MediaRecorder codecs differ between browsers (Chrome and Firefox record webm/opus, Safari records mp4/aac), and some Android WebViews have no MediaRecorder.
- Web Audio raw capture works on all of them.
- WAV lets the server measure the actual duration exactly from the byte count, as DC-002 requires, without a decoder library.
- At 16 kHz mono, 30 seconds stays under 1 MiB.

## Privacy and security

| Rule | How |
|---|---|
| No raw audio in storage | Samples live in JS memory only and are zeroed on stop, cancel or error. The server overwrites the request buffer (`fill(0)`) after the provider call. Nothing is written to a database, file, cache, localStorage, sessionStorage or IndexedDB. The text is returned once and not stored either. |
| No raw audio in logs | The API runs with `logger: false`; DC-029's access log writes only allow-listed fields (request id, method, route template, status, duration, error code/class). The upload object has no enumerable fields and serialises as `"[audio form]"`, so neither error handlers nor the DC-003 body walkers can print it. A unit test bans `console.*`, logger calls and storage APIs in the voice code. |
| Key absent from frontend | `OPENAI_API_KEY` is read by the API only. The browser talks to Plan Pal's API, never to the provider. A unit test scans `apps/web/src` (and `apps/web/dist` when built) for the key name, the provider host and `sk-` strings. An e2e test asserts the page makes no request to any other host. |
| Free never triggers provider calls | Off by default, plus an allowlist checked before the body is read. A test asserts the provider is never called for a Free account. |

## Configuration (server only)

| Variable | Meaning |
|---|---|
| `TRANSCRIPTION_ENABLED` | `true` to switch on. Empty or `false` means off. Any other value fails startup. |
| `TRANSCRIPTION_ALLOWED_OWNERS` | Comma-separated account UUIDs allowed to use voice. It must not be empty when voice is on. |
| `OPENAI_API_KEY` | Required when on. |
| `OPENAI_TRANSCRIPTION_MODEL_ID` | Required when on. `gpt-transcribe` is a candidate and is **NOT LIVE VERIFIED** (see the version manifest). |

If voice is on and a value is missing or invalid, startup fails and names the variables only, never their values.

## Provider processing (spec section 6: disclose and document)

**Disclosure in the product.** Before anything is recorded, the voice page says that the recording is sent once to **OpenAI**, the speech-to-text provider, only to turn it into text, that Plan Pal does not save the audio, and what OpenAI's published API policy says about it (see below). The e2e test checks this text is on the page.

**Configured handling.**

| What | Setting |
|---|---|
| Provider and endpoint | OpenAI API, `POST /v1/audio/transcriptions` (`OPENAI_TRANSCRIPTION_MODEL_ID`), called from the API server only with the server-side key |
| What is sent | One 16 kHz mono WAV (≤ 30 s), the model id and nothing else: no account id, email, task data or file name other than `speech.wav` |
| Retries | None (`maxRetries: 0`): each recording reaches the provider at most once |
| Timeout | 20 s; on timeout or failure nothing is kept and the person can retry or type |
| Plan Pal storage | None: no database row, file, cache or log holds the audio or the transcript |
| OpenAI retention (published) | OpenAI's "Your data" page (developers.openai.com/api/docs/guides/your-data, read 2026-12-15) lists `/v1/audio/transcriptions` as: not used for training, abuse-monitoring retention **None**, application-state retention **None**, eligible for Zero Data Retention. Re-check this page before release, because provider terms can change. |
| Organisation controls | The OpenAI project used in production should be the team's own project; Zero Data Retention can be requested for it, but it is not required for this endpoint by the published table. |

If the provider or its terms change, update the page text (`VoicePage.tsx`, `data-testid="voice-disclosure"`) and this table together. DC-041 adds the explicit consent step before the first transfer.

## Shared decisions (to confirm with reviewer B)

1. **Gating before DC-056/058 and DC-041 exist:** off by default plus an owner allowlist. A non-allowed owner gets `429 QUOTA_EXHAUSTED`, meaning zero funded voice quota, which is how Free is described in Section 21. When entitlements land, the allowlist check is replaced by the entitlement check at the same point.
2. **The readiness check is an empty upload.** It reuses the DC-002 operation instead of adding an endpoint to the contract. A capability endpoint can replace it later without changing the page's states.
3. **The only upload format is 16 kHz mono PCM16 WAV** (see above).
4. **Synchronous 200 only.** The contract allows `202` plus a job (DC-045), but 30 seconds of audio transcribes well within the 20-second timeout, and jobs are not built yet.
5. **The in-flight limit is per API instance, in memory.** A shared limit belongs with the rate-limit and quota work.
6. **The entry point to `/voice`** (a sidebar link or a microphone button in Add task) is left to the shell owner, so DC-020 doesn't change `AppShell.tsx` or `routes.ts`.
7. **`live-stack.ts` gets an optional `env` option and a `logs()` reader** (additive; existing specs are unchanged). The live voice spec uses them to switch voice on for the test owner only, and to point the real adapter at a local stand-in with `OPENAI_BASE_URL`, a standard OpenAI SDK setting. Production never sets it.
8. **The voice page stops at the editable transcript** (review: Section 6 voice pipeline). The first version had an **Add as task** button that posted the transcript straight to `POST /api/v1/tasks`, which skipped the agreed *interpret → structured preview → explicit confirmation* steps. It is removed. DC-020's outcome is editable text; DC-023 connects the transcript to DC-021 (drafts) and DC-022 (confirm). Until then the person can copy the text or use **Add task by typing** (the manual fallback Section 6 requires).

## Limitations

- **Live transcription with the real provider has not been run**, because there is no funded key yet. The automated tests use a fake provider, or the real adapter talking to a local stand-in over HTTP (unit tests, the outcome demo, and `voice-live.spec.ts` on the built server with PostgreSQL). See `docs/evidence/dc020/live-device-checklist.md`.
- **`OPENAI_BASE_URL`** (read by the OpenAI SDK) redirects provider calls. Only the live e2e test sets it, and deployments must not.
- **Phones need a secure origin (https)** for the microphone. `localhost` counts as secure on the desktop. A phone needs USB port forwarding (Android) or an https tunnel (iPhone), and the tunnel origin must be added to `ALLOWED_ORIGINS`.
- **Cancel during an upload** aborts the browser request at once, and the page ignores any late answer. If the request already reached the API, the server still finishes that one provider call (it can't be recalled); the text is discarded and nothing is stored.
- **A future Content-Security-Policy** must allow `blob:` for `script-src` or `worker-src`, because the AudioWorklet module is loaded from a blob URL. There is no CSP today.
- **Consent and entitlements are not built.** No AI-consent prompt exists yet (DC-041), and no plan or quota accounting exists yet (DC-056/058).
