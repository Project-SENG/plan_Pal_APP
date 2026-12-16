# DC-012 · Task capture and detail experience

Owner A · Reviewer C · Local branch `arda-dc-012` · Base `2b7acb484340b19d10f1e7c55c750e85a02cb7de`

[Verification](verification.json) identifies the tested code commit, runtime, changed files, commands, actual results and logs. The inputs are Blueprint sections 3–8, DC-006 through DC-008, DC-010 and DC-011. The implementation also uses DC-013's matrix, DC-018's time conversion and DC-023's review fields. No API, schema, migration, dependency or visual token changed.

## Behavior

Use Add task from the shell or New task in Tasks. A title is sufficient. Add notes, minutes, a local deadline in the profile timezone, an active goal, list and consequence as needed. Search Tasks, open a row or use Edit task and priority from a matrix detail link. The drawer displays the saved classification, explanation, evidence references, reason codes and stale status. Pending results refresh while open.

Answer known policy questions and save, then reopen the task to inspect the result. Choosing Yes or No locks the selected dimension. Return to automatic releases its lock. Task changes send only edited fields so unrelated server changes survive a reapply. A version conflict loads the current record alongside the draft. Discard clears the draft. Escape closes the native modal and restores focus, retaining edits for this tab and account. A failed priority write after successful capture retries against the created task.

Signed-in list navigation reads private lists. Create lists under Tasks, then use Manage list to rename, change sort order, archive, restore or choose a destination before deleting. The server moves tasks and deletes the list transactionally.

## Acceptance evidence

[Component and unit tests](../../../tests/foundation/task-editor.test.ts) · [Live browser scenarios](../../../tests/e2e/tasks-live.spec.ts) · [Matrix regression](../../../tests/e2e/matrix.spec.ts)

| Criterion | Verification | Screenshot |
| --- | --- | --- |
| Title-only capture on all tiers | Unit test checks the exact minimal body. Keyboard browser test saves through the real API. The shared create path has no tier branch. Separate paid identities cannot be verified here. | [Capture](screenshots/capture-1440.png) |
| Paid classification and clarification when funded | **Partial.** The stored contextual result scenario first asserts manual initialization. It seeds a policy result in the disposable database, answers the two questions via DC-011 and observes Q2. Paid dispatch remains blocked upstream. | [Clarification](screenshots/clarification-768.png) |
| Free manual controls and no AI call | The keyboard scenario waits for the drawer and profile, checks for paid actions, watches interpret and classification traffic, and waits for the filtered task response. A loopback provider counts calls across all task scenarios and must receive zero. | [Manual controls](screenshots/conflict-390.png) |
| Persist edits and optional fields | Full form survives reload at 390 px. The list scenario checks a stale write, rename, sort order after reload, archive, restore and reassignment. A competing PATCH preserves the other writer's title, displays minutes and Istanbul local time, and saves local notes. | [Full form](screenshots/capture-390.png) · [Conflict](screenshots/conflict-1440.png) |
| Network failure preserves text | Abort POST, check notes, reload, restore and retry. Abort priority after creation and verify exactly one task exists after retry. | [Form](screenshots/capture-768.png) |
| A correction locks only its dimension | Live answers yield Q2. Lock urgency to reach Q1, verify importance stays unlocked, then release urgency and verify Q2. A second scenario locks importance alone. | [Saved lock](screenshots/locked-390.png) |
| Invalid fields are labeled | Component test checks linked messages. Chrome checks blank title, invalid minutes and accessible description. Unit tests cover a nonexistent local time, a repeated hour in New York and an unavailable profile. | [Validation](screenshots/invalid-390.png) |
| Keyboard and responsive drawer | Keyboard entry, focus traversal, Escape, opener restoration and Enter. Drawer width assertions at each screenshot size. | [All screenshots](screenshots/) |
| Draft privacy and retention | The live editor keeps a priority selection across Escape and removes the draft when reverted. Sign-out clears all draft keys and signing back in opens a blank title. An account switch clears only task keys while a same-user token refresh preserves them. | |
| Task search | Fake timers verify cancellation and the 250 ms delay. The browser waits for the matching search response and checks the saved task. | |

### Review fixes and regression checks

The session boundary clears task drafts on sign-out, expired sessions and user changes. Initial session loading and token refresh preserve same-user drafts. The editor compares the route default and empty optional answers against their initial values. The list route supplies the draft key before sidebar data arrives.

All signed-in routes load private lists. Command tests wait for active route handlers at teardown. The list tools distinguish stale versions, missing lists, permissions, invalid input and service failures. Conflict details show the profile zone and minutes. Spacing and row height use existing design tokens.

With the original application at `833daa8`, all four new unit cases failed. The old model lacked the search scheduler and specific deadline messages, and switching accounts left both draft keys. The two new browser cases exposed retained keys after sign-out and after reverting a selection. The extended conflict and list cases failed on raw values and the generic error. The Free scenario already passed before the fix. Its additional controls and traffic checks guard against future paid actions.

After the fixes, all 10 task unit cases and all 23 task and command browser cases passed in focused runs. The browser run used `E2E_WEB_PORT=5187`. The [full browser run](logs/test-e2e.log) passed all 67 cases on the first attempt at the tested commit using the default port 5173. The runner checks the configured origin and requires that exact port.

## Shared decisions for review

- DC-008 creates the classification row with its manual default. The DC-002 profile has no tier, consent, balance or reservation fields. The API includes a classification service but no registered funded capture dispatch. This matches the DC-022 finding. Keep capture available and display the returned state. Never infer eligibility from a model ID, enqueue a provider call from the browser or simulate a paid result. C should review the dispatch boundary when entitlement and funding are connected.
- DC-011 stores open question IDs privately. The detail contract returns the policy explanation and evidence. The UI matches known DC-010 policy question text after the Questions marker to DC-011 answer IDs. Unrecognized or extraction-specific questions remain visible in the explanation. They cannot be submitted reliably without structured IDs. Stale prompts are disabled. A wording change needs coordinated review.
- DC-023 and manual capture share Title, Notes, Duration and Deadline markup. Command review retains uncontrolled defaults, its existing names and its separate replacement and confirmation logic. Manual capture uses controlled inputs and field-specific errors. No command execution behavior changed.
- Task edits and clarification answers are separate saves because editing the source text can invalidate the open questions. Priority is a separate versioned operation. Reapply uses the freshly loaded version and the original field differences.

## Limits and reproduction

Use the manifest Node and npm versions and a loopback PostgreSQL database. Build before browser tests. Set `TASK_SCREENSHOT_DIR=docs/evidence/dc012/screenshots` for the browser run. Chrome records the form, validation, clarification, lock and conflict states at 1440, 768 and 390 pixels. Browser tests use local identity and provider fixtures. The three opt-in live classification tests were skipped. No real paid account, provider, physical device, screen reader or owner review was exercised.

Session storage is best effort. If unavailable, edits remain in memory while the drawer is open. A lost response after a successful create cannot be safely deduplicated by this client because task creation has no idempotency key. Check Tasks before retrying an ambiguous create. A confirmed create followed by a failed priority request is covered separately.
