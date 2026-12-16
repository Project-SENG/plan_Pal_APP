# DC-028 comparison with the DC-005 boards

Compared on 16 December 2026. The boards are the visual reference page built for DC-005 (14 groups, 111 states). The page is too large for the repository and is private to its author, so the side-by-side sheets are stored in [`docs/evidence/dc028/board-comparison`](../../evidence/dc028/board-comparison). Each row shows the board at desktop width, the app at 1440 px, the board at mobile width and the app at 390 px.

This is a comparison by eye of the default state of each group, 26 pairs in the light theme. The other board states were not compared one by one. The sample data differs, so only layout, components, labels and actions were compared.

## Fixed in DC-028

| Board | Difference | Fix |
|---|---|---|
| AUTH-01, 04, 06; ONB-01 | No logo mark on sign-in, sign-up and reset. No brand at all on onboarding. | The DC-004 mark is shown on all four. |
| TSK-01, TSK-06 | A task with no priority read "Manual priority". The specification says unclassified tasks show "Needs clarification", and the count on the same page already did. | The row now reads "Needs clarification". |
| HLP-04, settings, sign-in | Links styled as buttons were underlined outside action rows. | Button links are not underlined. |
| PAY-01 | "Try again" on Plans was enabled but did nothing. | It is disabled, like the other unbuilt actions, unless an error or offline state is shown. |

## Departures that need a decision

None of these was changed, because each one alters a layout or a feature that another ticket delivered. "Keep" is the proposal from A. The PO and C decide.

| # | Board | App | Proposal |
|---|---|---|---|
| 1 | Page title in the header bar | Title at the top of the page content | Keep (DC-006) |
| 2 | Sidebar: Today, Tasks, Matrix, Schedule, then Lists | Today, then Lists with All tasks, then Views, then More | Keep (DC-006) |
| 3 | TSK-06: All / Active / Done tabs | Search, status and quadrant filters | Keep (DC-024) |
| 4 | Task rows: quadrant tag and a "…" menu | Quadrant as text and a Details link. Move, duplicate and delete are not in the row. | Follow-up: row menu (TSK-09) |
| 5 | DET-01: task detail is an editable drawer | A read-only page with an edit drawer. It shows internal names such as `classification.important_lock`. | Keep the page. Follow-up: readable evidence labels |
| 6 | MTX-01: quadrant meaning under each title ("Urgent and important") | Title only | Follow-up: add the meaning line |
| 7 | SCH-01, PLN-01: hour grid on desktop | Day columns and lists | PO decision |
| 8 | PLN-01: the board opens on the proposal | Options first, then the proposal | Keep (DC-019): nothing can be proposed before a range is chosen |
| 9 | ONB-01 to 05: four short steps | One form | PO decision |
| 10 | ACC-01: name, security, delete account | Planning profile only. Deletion is DC-040. | Follow-up with DC-040 |
| 11 | VOI-01: 72 px microphone button and usage meter | Text command first, then a normal button. No meter. | Keep (DC-023). The meter belongs to DC-068. |
| 12 | Radio buttons | Theme and plan range are radio buttons drawn as check boxes. The boards draw them the same way. | Follow-up: round radio style |
| 13 | AUTH-04: name field, terms consent, 10-character minimum | Email and password, 12-character minimum, no consent box | PO decision on consent |
| 14 | Plans, billing, wallet, referrals, templates, institution, privacy, help: full screens | Placeholders with disabled actions | Expected. The features belong to later tickets. |
| 15 | AUTH-01, 04, 06: logo centred above the card | Logo aligned with the left edge of the card | Keep (DC-007), or centre it: PO decision |
