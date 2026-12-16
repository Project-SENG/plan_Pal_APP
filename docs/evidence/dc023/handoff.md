# DC-023 · Voice and typed command interaction

Owner A · Reviewer C · Local branch `arda-dc-023` · Base `2d7a9c612f3471930e9fa10666a2a41e048bc668`

[Verification](verification.json) records the tested code revision, file list, runtime, commands, results and logs. Inputs are Blueprint sections 3–8 and DC-002 v1 endpoints at the base revision, with DC-006, DC-019, DC-020, DC-021 and DC-022. No migration, schema, endpoint, package, token or environment changes. The test compiler uses the web project's JSX setting for the component test.

## Behavior

From Today, choose **Type or speak a command**. The existing /voice route accepts text even when speech is unavailable. Voice starts on request. The recording indicator, elapsed time, 30-second limit and transcription controls come from DC-020. Correct the transcript, then choose **Preview command** or press Enter. Shift+Enter adds a line.

The panel sends the text for interpretation, reads the profile timezone, and displays the action, target and relevant local dates. Edit title, notes, duration or deadline for task actions, or start and end for schedule changes. **Review changes** submits a complete replacement with the draft version. A separate **Confirm** executes the reviewed revision. Complete, reopen and unschedule use the resolved target. The plan action generates a proposal. **Review plan** opens the original proposal in DC-019, where Apply remains a separate decision.

Below the editor the panel states: "Paid command preview sends only the text of your command to OpenAI (no task names, IDs or dates). OpenAI may keep abuse-monitoring logs for up to 30 days." This matches `route.ts`, where the provider call has `instructions: buildInstructions()` and `input: text` only, and the provider table in `docs/architecture/command-interpretation.md`. The disclosure has its own test id, `command-disclosure`. When a command matches several tasks, each choice shows title, notes, duration, due date and list name. Internal task IDs are not shown.

## Acceptance evidence

[Browser scenarios](../../../tests/e2e/command-live.spec.ts) run against the built API and disposable PostgreSQL with local identity, interpretation and transcription fixtures. [Unit and component cases](../../../tests/foundation/command-panel.test.ts) check review states, field restrictions, deadline precision, block versions, late acknowledgement and ambiguous or missing local times.

| Criterion | Automated check | Visual evidence |
| --- | --- | --- |
| Review a recording | Fake microphone, corrected transcript sent to interpretation, preview discarded | Listening, transcript |
| Real create and correction | Edit title and duration, PATCH, confirm, SQL checks one row with the edited duration | Preview, done |
| Real scheduling and mobile | Use an explicit Istanbul date, edit both times at 390 px, verify UTC instants in SQL, page width and 48 px confirm target | Schedule |
| Cancel before execution | Escape restores input focus, zero confirmations or tasks. Pending interpretation aborts. A valid response released after cancellation leaves the editor empty with no confirm | Preview before cancellation |
| Denied microphone and recovery | Denial focuses typing. Failed interpretation retains text and focus | Transcript shows the shared editor |
| Repeated confirmation | Two immediate clicks, lost response after commit, retry with identical key, one task | Done |
| Rejected confirmation and late finish | Real deadline rejection, check the acknowledgement, PATCH, confirm with a new key and verify one saved block | Browser and SQL assertions |
| Conflicting edit | A competing PATCH triggers 409. The edited title remains visible and Edit command starts another preview | Browser assertions |
| Uncertain result | Leave without checking warns about a possible save and resets the editor with one confirmation attempt | Browser assertions |
| Keyboard and clarification | Keyboard selects one round radio and completes only that row. Duplicates in different lists show `List: <name>` and no task ID suffix. Unresolved input stays editable until another preview | Clarification |
| Disclosure | Exact disclosure text under `command-disclosure`, separate from the `voice-next-step` notice | Listening, transcript |
| Plan | Advance the browser clock six minutes, open the same proposal and verify zero automatic blocks. Reload shows a missing-preview notice and generation options | Browser assertions |
| Plan my week (this week) | Free time covers the whole current week from Monday 00:00. "Plan my week" with `this_week` is interpreted and confirmed on the live stack. One new proposal, every placement starts at or after the time before Confirm, the new Q1 task is placed or listed as unplaced, and no block is written. No weekday or wall-clock wait is assumed | Browser assertions |

### Regression check

With the application files temporarily restored to `80a6040`, all seven selected browser cases failed. The old app lost the cached plan after six simulated minutes, omitted the reload notice, rendered square radios, lacked conflict recovery guidance and omitted the uncertain-result warning. Two cases also cover behavior that already worked. The valid late draft was ignored, but the editor returned to the voice-only heading. The real late confirmation used a fresh key after PATCH, but checking the box left the rejection alert visible. The original application files were then replaced with the fixes.

Review round 1: with the command panel files temporarily restored to `c89c5b6`, the disclosure case and the duplicate list-name case failed and the rest passed. The "Plan my week" case passes on `c89c5b6` because the planner already starts at the later of now and the range start. To show that the case can fail, the planner floor in `packages/domain/planner/index.ts` was temporarily changed to the range start only: the case then failed. All files were restored before the evidence run.

## Screenshots

- Listening · [1440 px](screenshots/listening-1440.png) · [768 px](screenshots/listening-768.png) · [390 px](screenshots/listening-390.png)
- Transcript · [1440 px](screenshots/transcript-1440.png) · [768 px](screenshots/transcript-768.png) · [390 px](screenshots/transcript-390.png)
- Preview · [1440 px](screenshots/preview-1440.png) · [768 px](screenshots/preview-768.png) · [390 px](screenshots/preview-390.png)
- Clarification · [1440 px](screenshots/clarification-1440.png) · [768 px](screenshots/clarification-768.png) · [390 px](screenshots/clarification-390.png)
- Schedule · [1440 px](screenshots/schedule-1440.png) · [768 px](screenshots/schedule-768.png) · [390 px](screenshots/schedule-390.png)
- Done · [1440 px](screenshots/done-1440.png) · [768 px](screenshots/done-768.png) · [390 px](screenshots/done-390.png)

## Shared decisions for review

- DC-012 is missing. Task fields stay inside command review. The existing manual Add task entry remains in the shell. This ticket supplies no general task editor.
- DC-020 hands its editable transcript to the same panel as typing. The recorder ignores a timeout result if cancellation occurred during cleanup. Existing audio handling and copy remain available.
- A null action without candidates requires corrected text and reinterpretation. Duplicate candidates use owned details for selection. Missing edits or times must be supplied before a replacement can be reviewed. Block-only targets use the planner's task lookup.
- Cancel or Escape abandons capture, interpretation or draft editing before confirmation. The server may retain a temporary draft until expiry. Once Confirm sends a write, aborting the browser request cannot guarantee rollback. The panel locks the action during confirmation and offers same-key retry after an uncertain result. Leave without checking clears the panel without another request. The action may already be saved. A rejected confirmation can be edited and a successful PATCH starts a new revision with a fresh key. The key lives in this mounted panel. Reloading loses the retry context.
- The plan link passes an opaque ID. The account-scoped query cache keeps command proposals for the session without idle eviction. Server expiry still governs Apply. A reload loses the in-memory proposal. With no proposal read endpoint, the review page explains the loss and offers generation options.
- When a target must be selected, DC-021/DC-022 return `payload: null` alongside the candidates. Interpreted times are lost and the user must enter them again.
- Classifier startup for command-created tasks is deferred upstream. The team still needs to agree on when and how classification starts.

## Limits and reproduction

No physical phone, live speech service, paid interpretation, screen reader or owner review was exercised. Chrome used synthetic microphone input and resized viewports. DC-041 consent, paid eligibility and funded automatic classification remain upstream work. Free accounts still learn that commands are paid only after the first preview attempt (429, no provider call); `/me` carries no plan tier, so an up-front notice is a follow-up. Existing server allowlists still apply. No classification dispatch is added here.

Use Node and npm versions from the manifest, build before E2E and provide a loopback PostgreSQL DATABASE_URL. Set COMMAND_SCREENSHOT_DIR to this screenshots directory to regenerate images during the browser suite. The live stack uses disposable databases and a loopback provider. Recovery cases start a fresh API instance and owner to stay within the ten-interpretations-per-minute limit. The three optional live classification cases remain disabled. Reviewer C should check the manual fallback boundary and the transition from confirmation to proposal review.
