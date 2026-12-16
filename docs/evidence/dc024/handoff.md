# DC-024 · Today and searchable task workspace

Owner A · Reviewer C · Plan Pal Complete Product Delivery Specification v1.0, sections 3–8 and DC-024

The signed-in home screen shows scheduled work for the profile day, important unscheduled tasks, the Matrix clarification count and planned minutes. Tasks and private lists share search, status and quadrant filters, task details and reversible completion.

Local repository `plan_Pal_APP-dc024`, branch `arda-dc-024`, base `7c5ce40a5b8c5a429c2339bacc021dbd1202d667`. [Verification](verification.json) lists the tested commit, changed paths, runtime, commands, results and screenshots. The implementation uses the existing v1 API, DC-012 editor, DC-013 Matrix rules, DC-018 profile time helpers and shared web styles. No API, migration, schema, dependency or token changes.

## Acceptance evidence

- [Live browser tests](../../../tests/e2e/today-live.spec.ts) use the built API, a disposable PostgreSQL database and local identity. Two 30-minute blocks start at 00:00 and 09:00 in Europe/Istanbul. A block ending at midnight and another starting the next day contribute zero. The remaining important task is unscheduled. One manual task needs clarification. Q2 reduces the total to 30 minutes and the clarification count to zero. Searching for notes leaves one row. The test follows the task and schedule links and checks that no score appears.
- The second browser case interrupts the list request, retries against the API, completes a past-due task, checks the completed filter and restores it with Undo. The third creates 51 matching tasks and verifies exact ordered titles across the cursor boundary and both Load more actions.
- [Unit tests](../../../tests/foundation/workspace.test.ts) cover overnight clipping, both New York DST transitions, overdue status, overlapping pages and repeated cursor rejection.
- [Desktop](screenshots/today-1440.png), [tablet](screenshots/today-768.png) and [phone](screenshots/today-390.png) show the same signed-in fixture in Chrome. The browser test checks horizontal fit at each width.

## Shared decisions for review

Today defaults to open work. Tasks defaults to all statuses. Counts and minutes follow the active filters. The clarification count follows DC-013, including manual and pending items. It links to Matrix, which has its own filters. Importance comes from the stored flag. A block on another date prevents a task from appearing as unscheduled. Planned minutes count the intersection of each block with the half-open profile day. The clock refreshes every 30 seconds and on window focus.

The list endpoint omits classification dimensions and blocks. The schedule endpoint only covers a bounded range. Following DC-013 and DC-018, the client reads filtered cursor pages and fetches unique task details in batches of six. Totals cover all matches before the first 25 rows are shown. This costs one detail request per match and the reads do not form a transactional snapshot. Large accounts may need an upstream aggregate or expanded list contract. No such contract was introduced here.

## Reproduction and limits

Run `npm ci` and the [manifest commands](verification.json) with a loopback database URL in the process environment. Build before Playwright. Set `CI=1`, `E2E_WEB_PORT=5189` and `TODAY_SCREENSHOT_DIR=docs/evidence/dc024/screenshots` for the browser run. Local fixtures require no paid provider. The optional live classification cases were skipped.

Independent review by C and visual sign-off remain pending. No external configuration blocked local verification. No physical device, native client or screen reader was tested. No publication was requested. The next step is review of the screenshots, clarification semantics and detail-request cost with C.
