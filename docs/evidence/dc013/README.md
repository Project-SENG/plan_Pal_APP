# DC-013 completion evidence (Live priority matrix)

Owner A, Reviewer C. PR: matrix: live priority matrix (DC-013).

## Commands and results
Run in a scratch workspace (flat install, system Chrome), not with the repo's own scripts; CI runs those.

| Check | Command | Result |
| --- | --- | --- |
| Unit | `npx vitest run tests/foundation` (matrix.test.ts, matrix-labels.test.ts) | 13/13 passed |
| Types | `npx tsc --noEmit` (web tree, e2e spec, playwright config) | clean |
| e2e | `npx playwright test tests/e2e/matrix.spec.ts` (Chrome, Vite dev, API mocked) | 3/3 passed |
| Contract | 40 `PATCH /priority` bodies the UI can build (4 quadrant moves + 36 undo combinations) validated against `PriorityPatch` | 0 rejected; empty body rejected |
| Mutation | Undo changed to always lock | 2 unit tests + the e2e Undo test failed; restored, all pass |

## Outcome demonstration (what the e2e proves)
- Each quadrant fixture appears exactly once; an unknown priority stays in "Needs clarification", never Q4.
- Moving a task changes the quadrant and the counts; reload shows the same.
- Undo returns an automatic classification to automatic and keeps its reason; a hand-set task returns to its quadrant.
- A manual move is not labelled "Paid contextual assignment"; a quadrant with one user-locked dimension reads "Partly set by you".
- Add Task saves a date as the end of the local day (23:59:59).
- Keyboard: the quadrant select changes with ArrowDown. Mobile (<= 900 px) is one column, no horizontal overflow.

## Screenshots
Not included in this PR. The e2e test checks the layout at 390, 768 and 1440 px (column count and no horizontal overflow) and can write `dc-013-matrix-{390,768,1440}.png` when `MATRIX_SCREENSHOT_DIR` is set.

## Limitations
- No screenshots in the PR (see above).
- The e2e mocks the API, so "reload identical" is proven against the mock, not the real backend. The mock follows DC-011 (read from its code and checked against the schema), but no real-server run was done.
- The list view makes 1 + N requests (`GET /tasks`, then `GET /tasks/{id}` per task, 50 per page) because the list has no classification.
- `classification.stale` is not shown; after a text edit an outdated quadrant looks current.
- Rapid double changes can give a 409; the page refetches and shows a toast. Undo is one level.
- DC-012 dependency status was not checked.
- The repo's own `npm test`, lint and PostgreSQL tests were run by CI, not locally.

## Handoff
Backend: none changed (uses `PATCH /tasks/{id}/priority` from DC-011). Not taken from PR #15: its backend duplicate and its e2e runner changes. Jira status is set by the owner; Group C reviews.
