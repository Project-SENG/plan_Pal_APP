# DC-028 · Visual and accessibility acceptance

Owner A · Reviewer C · Plan Pal Complete Product Delivery Specification v1.0, sections 3–8, section 12 visual and usability gate, and DC-028

**Status: not ready to accept. Product Owner feedback is still missing.** The rest of the first review is answered below. The [acceptance record](../../design/acceptance/README.md) has the coverage, rules, defects and open decisions.

Branch `arda-dc-028`, base `da6a55ee79df78a7552aa4c075dfff00f15555d0` (DC-024). The tested commit is `a922a6aa68173b9e48f4b3e87f6c875afb6f0023`. [Verification](verification.json) lists the changed files, commands, results and screenshots. No API, migration, schema, dependency, token or product rule changed.

## Acceptance evidence

| Criterion | Evidence | State |
|---|---|---|
| All screen groups at 390, 768 and 1440 px | [Live browser audit](../../../tests/e2e/acceptance-live.spec.ts): 26 views plus the add-task drawer and mobile menu, 192 view checks in seven runs, and 23 more at real 200% zoom. The [report](audit.json) has 0 issues. | Done (web) |
| No clipped labels or page overflow, contrast, labels, touch targets | Checked on every view. Touch targets are checked at 390 and 768 px. | Done (web) |
| No dead controls | Checked on every view. Enabled buttons on the placeholder screens are also clicked. | Done |
| Keyboard and focus | 104 focus walks (1440 and 390 px, light and dark), 10 modal checks, and [four keyboard-only flows](../../../tests/e2e/acceptance-keyboard-live.spec.ts). | Done (web) |
| Comparison with the DC-005 boards | [26 pairs by eye](../../design/acceptance/board-comparison.md), with [side-by-side sheets](board-comparison/). 15 differences need a decision. | Decisions pending |
| PO feedback on the actual screens | [PO review page](../../design/acceptance/po-review.md), empty | **Pending** |
| Native clients (section 16) | None exist in this repository. Proposed move to DC-053. | Needs C and PO |

## Defects found and fixed

The first round fixed seven defects. This round fixed four more: small touch targets in the shell at 768 px, focus lost after a Matrix move, focus lost between plan review steps, and a dead "Try again" button on Plans. It also fixed the board differences that needed no decision. See the [defect table](../../design/acceptance/README.md#defects-found-and-fixed).

With the Matrix, plan review and Plans fixes reverted, the clarification, plan review and placeholder tests fail. With the fixes in place, they pass.

`tests/e2e/tasks-live.spec.ts` changed in two places. The unclassified row now expects "Needs clarification". The capture test now waits for the drawer to close before it reopens it, because it failed intermittently: 1 of 3 runs failed on `f9889c7`, before this round. After the change, 8 of 8 runs and the full suite passed.

## Questions from the first review

- `test:e2e` runs everything in `tests/e2e`, including the acceptance specs. The total is now 86.
- There were 165 view checks and 137 screenshots because the 28 checks in the 200% zoom run took no screenshots. There are now 192 checks and still 137 screenshots, because the new 768 px touch run takes none either.
- Placeholder screens can be reached from the sidebar. The label and dead-control checks did run on them; the earlier text was wrong to suggest otherwise.
- The three skipped tests are the live classification cases in `tests/evaluation/classification/live.test.ts`. They call a real paid provider and need an explicit opt-in.

## Reproduction and limits

Run `npm ci` and the [manifest commands](verification.json) with a loopback database URL in the environment. Build before Playwright. The manifest lists the variables for the browser run. Set `ACCEPTANCE_REAL_ZOOM=1` only on a machine with a desktop Chrome; CI skips that test.

The checks use local fixtures for identity and providers. No screen reader, physical phone, Safari, Firefox or native client was tested. The audit covers a subset of WCAG 2.2 AA.

Next: merge #30 first, then retarget this PR to `main` and rerun the tests. C reviews the changes, and the PO fills in the review page.
