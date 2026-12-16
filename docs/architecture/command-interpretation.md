# Typed and spoken command drafts (DC-021)

**Outcome:** every supported command produces an editable action draft, and never an immediate change. A typed sentence, or a DC-020 transcript, goes to `POST /api/v1/commands/interpret` and comes back as a DC-002 `CommandDraft`. Executing a draft is DC-022's confirm step.

## Pipeline

1. **Checks:**

   | Check | On failure |
   |---|---|
   | Identity | 401 |
   | Commands enabled | 503 |
   | Owner funded | 429 `QUOTA_EXHAUSTED`; Free gets this before any read or provider call |
   | `CommandInterpret` body (1–2000 characters) | 422 |
   | One interpretation in flight per owner, and at most `COMMANDS_PER_MINUTE` (10) per owner per rolling minute and (DC-029) `COMMANDS_PER_DAY` (500) per rolling 24 h | 429 `RATE_LIMITED` (invalid or refused requests don't count; the rolling limits send `Retry-After`) |

2. **Snapshot.** A read-only, repeatable-read transaction loads:
   - the profile time zone and `schedule_version`;
   - the owner's own tasks, each with its block if it has one.

   That's all the command may refer to.
3. **Interpreter.** This uses the OpenAI Responses API with a **strict JSON schema** (`intent-schema.ts`):
   - `store: false`, **no tools**, a 20 s timeout. DC-029: one retry, only after a dropped connection or a 502/503/504, only inside the same 20 s (see `docs/runbooks/privacy-and-provider-limits.md`).
   - The instructions (`prompt.ts`, version **`dc021-intent-2`**) contain only the rules. **No date, time or time zone is given to the model**, so it has nothing to count from.
   - The user's text is passed separately, as data.
   - The model returns only: an intent, the user's words for the target task, field values, **the user's date and time words copied as said** ("tomorrow at 5pm", "by Friday"), plan options, and anything it finds unclear (`ambiguities`). **It never computes a date and is never given task ids.**
   - **Provider schema:** OpenAI's strict mode accepts only part of JSON Schema, so the schema sent to it (`PROVIDER_SCHEMA`) keeps the structure (types, enums, every property required, no extra properties) but drops length, size and range keywords such as `maxLength`. Those limits are all still enforced by the server's own strict check (step 4).
4. **Strict check** (`INTERPRETATION_SCHEMA`, with every limit). Output that isn't exactly the schema (an extra field, an unknown intent, an over-long value, a refusal) becomes a draft with one question. It is never partially used. A timeout or provider error is a 503 and stores nothing.
5. **Deterministic resolution** (`resolve.ts`, pure). See the rules below.
6. **One `command_drafts` row** is inserted (10-minute TTL from the DC-002 column default) and returned, validated against the contract. No task, block, plan, classification or execution row is written. The one other possible write: for an account that has never used the app, its **empty profile row** is created first (exactly what every DC-007/DC-008 route does on first use), because `command_drafts` references it. Creating that profile also creates its Inbox list, by the existing DC-002 trigger.

## Resolution rules

| Situation | Draft |
|---|---|
| Exactly one of the owner's tasks matches the words (exact title, then all words, then substring) | `payload` with that task's id and current version |
| Two or more tasks match (for example a duplicate title) | `payload: null`, `candidates` (max 10) and a "which one?" question |
| No task matches, or only a task in the wrong state (completing a completed task) | `payload: null`, with a question that says why |
| The model returns a task id | Used only if it is one of the owner's tasks. Any other id is **discarded and never copied** into the draft. |
| Date and time words | Resolved by the server with **DC-010's `resolveDatePhrase`** (`classification/dates.ts`), in the **profile** time zone at the server's clock (`timezone_hint` never overrides it). Same rules as classification: "next Friday", "03/04", "end of week" and similar are asked, never guessed. |
| Date words that are not in the user's text (the model changed or added something, e.g. turned "next Monday" into a date, or added "pm") | `payload: null` and a question. The model's version is never used. |
| A clock time that could be morning or evening: an hour 1–12 written without a leading zero and with no am/pm, with or without minutes ("at 5", "5:30", "5.30", "12:30", "tomorrow 5", "around 5"), in the date words or **anywhere in the user's text outside the task's title, notes and target words**, for create, edit, schedule or reschedule | `payload: null` and a "morning or evening?" question ("afternoon or just after midnight?" for 12). Detected by the server, not taken from the model. 24-hour times ("05:30", "09:00", "17:30") and times with am/pm are clear. Numbers inside a task name ("buy apples at 2 shops", "review by 5 people") are not read as times. |
| The model reports something as unclear (`ambiguities`) | Its notes become questions (`ambiguity_1`…, max 3, cleaned) **and `payload: null`**, even if everything else resolved. Candidates are kept. |
| A day without a time, for a deadline | End of that local day, 23:59:59 (team rule from DC-009/DC-011) |
| A missing time for a start, a skipped or repeated local time (clock change), an invalid date, or a time in the past | `payload: null` and a question. Never a guess. |
| A duration outside 15–480 minutes, or a deadline that can't be resolved | `payload: null` and a question (both handled the same way) |
| Scheduling a task with no duration | Question: set the duration first. The block length always equals the task duration (DC-015 rule). |
| The block would end after the deadline | Draft kept, `late_acknowledged` **not** set, plus a `late` question. The user must acknowledge it in DC-022/DC-023. |
| "Schedule" a task that already has a block | Becomes `reschedule` (and vice versa), visible in the draft's intent |
| Delete, or anything outside the 8 intents | `intent: null` and a question. Deletion is deliberately not a command (Section 6). |
| "Plan my week" | `generate_plan` with the local week bounds. It is a **proposal request only**. |

## Configuration (server only)

| Variable | Meaning |
|---|---|
| `COMMANDS_ENABLED` | `true` to switch on. Empty or `false` means off. |
| `COMMANDS_ALLOWED_OWNERS` | Comma-separated account UUIDs. Must not be empty when on. |
| `OPENAI_API_KEY`, `OPENAI_MODEL_ID` | Required when on. `OPENAI_MODEL_ID` is the DC-010 interpretation model (NOT LIVE VERIFIED). |

## Provider processing (spec section 6: disclose and document)

| What | Setting |
|---|---|
| Provider and endpoint | OpenAI Responses API (`OPENAI_MODEL_ID`), called from the API server only with the server-side key |
| What is sent | The command text the person typed or spoke and the prompt version's fixed instructions (`instructions: buildInstructions()`, `input: text` in `route.ts`). **No** time zone, date or reference time, task ids, task titles, notes, account id or email. |
| Output | Strict JSON schema only; no tools; 20 s timeout; DC-029: at most one retry of a dropped connection or 502/503/504 inside the same 20 s (the text may then reach the provider twice; `store: false` either way) |
| Plan Pal storage | The resulting **draft** (`command_drafts`, 10-minute expiry, owner-scoped). The command text itself is not stored or logged. |
| Provider storage setting | `store: false`, so no Responses application state is kept |
| OpenAI retention (published) | OpenAI's "Your data" page (developers.openai.com/api/docs/guides/your-data, read 2026-12-15): API data is not used for training; `/v1/responses` keeps abuse-monitoring logs for up to 30 days by default (none with Zero Data Retention or Modified Abuse Monitoring, which need OpenAI's approval). Re-check before release. |

**Disclosure in the product** comes with the command panel (DC-023: "Paid command preview sends only the text of your command to OpenAI (no task names, IDs or dates). OpenAI may keep abuse-monitoring logs for up to 30 days.") and the AI-sharing consent step (DC-041). DC-021 has no screen of its own; the endpoint is off by default and allowlisted until then. The voice page (DC-020) already names OpenAI for audio.

## Shared decisions (to confirm with reviewer B)

1. **Paid gating:** off by default plus an owner allowlist, the same as DC-020, until DC-041 and DC-056/058 exist.
2. **The model never sees task ids.** Targets are matched by the server against the owner's tasks. Any model-supplied id must be one of the owner's, or it is discarded.
3. **Converting schedule ↔ reschedule** when the task's block state says otherwise. It's shown in the draft's intent, so the user sees what will happen.
4. **A late block keeps its draft** with a `late` question, and `late_acknowledged` stays unset until the user agrees (DC-022/DC-023).
5. **A day-only deadline means 23:59:59 local**, the same as the manual form.
6. **Rate limits are per API instance, in memory:** one in flight and 10 a minute per owner. A shared limit belongs with the rate-limit and quota work.
7. **Dates are DC-010's:** the model copies words, `resolveDatePhrase` decides. A clock time 1–12 without am/pm or a leading zero ("5", "5:30", "12:30"), in the date words or in the text outside task names, is always asked.

## Limitations

- **The live model has not been run** (no funded key). All tests use a fake interpreter with the fixtures. The live accuracy target (20 of 24 spoken commands, Section 12) belongs to DC-025, and the same fixture sentences seed that corpus.
- **Title matching is lexical**: exact title, then all words, then substring. Synonyms ("the paper" for "Write report") produce a question rather than a guess.
- **Commands are English only** (Section 3 baseline).
- **Draft editing and confirmation are DC-022; the command panel is DC-023.**
- **No in-product disclosure yet** for typed commands: it belongs to the DC-023 panel and the DC-041 consent step (see Provider processing).
- **No AI-consent check yet.** DC-002 says a request without consent gets 422; the consent records arrive with DC-041. Until then the endpoint is off by default and allowlisted. When DC-041 lands, its check goes right after the allowlist check.
- **The provider schema has not been tried against the live API** (no funded key). It uses only the keywords DC-010's live schema also relies on (types, enums, required, `additionalProperties: false`), plus descriptions.
- **Time helpers:** `commands/local-time.ts` is another copy of the local-time helpers. It behaves the same as the planner's; merging them into one shared module is a follow-up (debt, not a behaviour difference).
