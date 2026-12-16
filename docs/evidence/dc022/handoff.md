# DC-022 — Confirmed command execution

Plan Pal Complete Product Delivery Specification v1.0, Sections 3–8. Group B implements and Group A reviews. The initial review approved the change with four P3 findings. The goal is one committed domain result per confirmed draft, including during simultaneous retries.

The repository is plan_Pal_APP on `arda-dc-022`, based on `c9fe06cce91a75c3ce7471486b7e78ec2529a077`. [Verification](verification.json) lists the tested commit, changed code paths, commands, logs and results. The implementation uses the DC-002 schema and migrations, DC-003 identity, DC-008 tasks, DC-011 classification lifecycle, DC-015 schedule rules, DC-016 proposals, DC-017 replay pattern and DC-021 drafts. No migration or contract change was needed.

## Behavior

- `PATCH /api/v1/commands/{id}` takes an expected version and a replacement action payload, a task selection, or both. It validates the action against the stored intent and the profile timezone. If candidates exist, the target must match an owned candidate at its recorded version. Selection cannot supply missing times or task edits. A successful edit returns a 200 CommandDraft with a new version and the original expiry. It clears resolved questions and candidates. No task or block is written.
- `POST /api/v1/commands/{id}/confirm` accepts an expected version and an idempotency key. Both endpoints use verified identity and take the profile lock before locking a draft. New confirmations check the draft owner, version, database clock and action. The existing task, schedule and proposal services check domain references and versions under their usual locks. A successful confirmation returns a 200 CommandResult. The domain change, execution record and draft deletion commit together.
- Create calls the same `createTask` as manual capture. Edit, complete and reopen use `patchTask`. Schedule, reschedule and unschedule use `createBlock`, `patchBlock` and `deleteBlock`. The latter returns the affected task ID internally while the manual DELETE still returns 204. Generate-plan calls `createProposal` only.
- The execution key is scoped to the owner. SHA-256 covers the JSON array of `confirmCommand`, lowercase draft UUID and expected version. Each edit changes the revision, so that pair identifies the reviewed payload. The stored result uses the same date normalization as HTTP. A matching retry returns it before any draft lookup. A mismatched hash returns 409 IDEMPOTENCY_KEY_REUSED. This implementation never purges execution records.

## PostgreSQL proofs

The [verbose suite](logs/test-commands-db.log) uses the DC-021 draft store, authenticated HTTP injection and a disposable migrated database.

| Test | Proof |
|---|---|
| 01 | Sequential replay returns the recorded task. One task and one classification exist. State matches manual capture. Another key cannot execute it. |
| 02 | Concurrent requests with the same key receive equal results with one task and record. |
| 03 | Changing either revision or draft under a used key returns the documented conflict. |
| 04 | Expired, stale and foreign requests leave all sampled owner tables unchanged for both endpoints. |
| 05 | Invalid fields and mismatched actions fail. Editing preserves expiry, advances version, invalidates the old revision and stops after consumption. |
| 06 | Unresolved completion fails. Foreign or conflicting selections fail. Only the chosen duplicate completes, then reopens. |
| 07 | Section 6 rejects status, goal_id, list_id and consequence with 422. Editing notes advances the task version. A stale completion rolls back. |
| 08 | An incomplete range fails. A plan with a placement replays with one proposal and zero blocks. |
| 09 | Schedule, move and remove preserve the task and advance the schedule version on each write. |
| 10 | Overlap returns the same code and message as manual scheduling without a write. |
| 11 | Placement outside availability matches the manual rejection and leaves state unchanged. |
| 12 | Deadline conflict matches the manual rejection. Acknowledging through an edit allows confirmation. |
| 13 | A foreign task embedded in a stored action cannot be completed. |
| 14 | Different concurrent keys produce one success and one missing draft. |
| 15 | A temporary database constraint rejects the record insert. All changes roll back and the same key succeeds after removing the constraint. |
| 16 | Concurrent confirmation and edit can only return 200/404 or 409 VERSION_CONFLICT/200, respectively. The database contains either one task with its classification and execution record, or just the revised draft. |
| 17 | Direct confirmation in a transaction with a different owner returns 404 NOT_FOUND before any write. The call bypasses HTTP identity checks. |

### Regression checks

With the implementation restored to edd81b4, tests 07 and 16 passed. Test 17 failed because the service was private. Exposing it showed the existing owner check already worked. Temporary changes that allowed goal edits, left a confirmed draft in place or removed the draft owner predicate caused 07, 16 and 17 respectively to fail. All temporary changes were reversed before verification.

## Shared decisions for review

- Keep the operation, draft ID and expected version as the confirmation hash input. Every update to command_drafts must increment version, including changes to the action payload or selected task. The revision therefore identifies the semantic payload. Hashing the stored action directly would require loading a draft that success deletes. DC-002 requires replay before draft lookup, expiry and version checks. Future writers must preserve this invariant.

- DC-002 has no consumed flag. Success removes the draft, so a fresh key or edit gets 404. Only the registered confirmation route defers the identity hook's path lookup to its transaction. Authentication and body reference checks remain active. This lets the owner replay a consumed draft.
- Expiry uses 409 VERSION_CONFLICT because DC-002 has no draft expiry code. Missing and inaccessible IDs yield 404. A null action or unresolved non-deadline question yields 422. A late placement goes through manual deadline validation. An explicit edited payload can carry `late_acknowledged`.
- Section 6 limits command edits to title, notes, duration and deadline even though the generic task edit schema also supports other fields. Complete and reopen are separate intents. A null intent requires reinterpretation. A replacement payload must provide the complete action when the interpreter saved no payload.

## Limitations and next action

Plan Pal Execution Blueprint, DC-008 "Persistent task lifecycle" (Plan-Pal-Execution-Blueprint.md, line 494), requires `manual_required` without a provider job unless the paid operation is entitled and funded. The baseline manual POST /tasks inserts a classification with default state `manual_required`. It has no funded automatic classifier dispatch. Test 01 proves initialization and parity only. Automatic paid classification remains an upstream dependency. The shared capture path needs eligibility, consent and quota checks plus dispatch before a funded classification run can be verified for both entry points. No provider was called or entitlement assumed.

Tests use simulated identities and draft fixtures. Live interpretation, UI and device testing are outside this API change. Group A should review the confirmation ownership boundary, consumed-draft semantics and classification dependency.
