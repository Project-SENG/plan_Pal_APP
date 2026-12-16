# DC-028 visual and accessibility acceptance

Owner A · Reviewer C · Blueprint section 7, section 12 visual and usability gate, DC-004 tokens, DC-005 screen specification.

This record covers the web client as built on branch `arda-dc-028`. The checks run in [`tests/e2e/acceptance-live.spec.ts`](../../../tests/e2e/acceptance-live.spec.ts). That browser test uses the built API, a disposable PostgreSQL database and the local identity provider. Screenshots, the audit report and the logs are in [`docs/evidence/dc028`](../../evidence/dc028/handoff.md).

## Coverage

| Run | Theme | Pointer | Screenshots | Focus walk |
|---|---|---|---|---|
| 1440 px | light, dark | mouse | yes | yes |
| 768 px | light | mouse | yes | no |
| 768 px | light | touch | no | no |
| 390 px | light, dark | touch | yes | yes |
| 720 × 450 px, the size of a 1440 px window at 200% zoom | light | mouse | no | no |
| Real 200% browser zoom in a 1440 px Chrome window, signed-in views only | light | mouse | no | no |

Every run also audits two states that appear only after an action: a week with a scheduled block, and a generated plan proposal. That makes 206 view checks in the first five rows. The real zoom run has 25 checks, but it has not been run since these two states were added. `audit.json`, `verification.json` and the screenshots predate them. The runs marked "no" under Screenshots are why there are fewer screenshots (137) than view checks.

| DC-005 group | Views audited |
|---|---|
| 1 Auth and account | sign-in, sign-up, reset-password (signed out); account |
| 2 Onboarding | onboarding |
| 3 Today, Tasks, Lists | today, tasks, list (a real private list with four tasks) |
| 4 Task detail | task-detail |
| 5 Matrix | matrix (one task per quadrant plus one that needs clarification) |
| 6 Schedule | schedule |
| 7 Plan preview | plan |
| 8 AI and voice | ai, voice |
| 9 Pricing and billing | plans, billing, state-error (`/billing?state=error`) |
| 10 Wallet and referrals | wallet, referrals, state-offline (`/wallet?state=offline`) |
| 11 Templates | templates |
| 12 Institution | institution |
| 13 Ads and privacy | privacy |
| 14 Settings and help | settings, help |
| Shell | add-task drawer; mobile menu at 390 px; not-found page |

## Rules checked on every view

The project has no axe dependency, and this ticket adds none. The audit computes the following rules from rendered styles in Chrome:

- **Page overflow:** the document is no wider than the viewport.
- **Clipped or off-screen text:** no element with its own text is clipped by overflow or ellipsis. No text lies off screen, except inside an intended scroll container.
- **Contrast:** every visible text element is measured against its effective background, including alpha blending. Normal text needs at least 4.5:1. Large text (24 px, or 18.66 px bold) needs at least 3:1. Disabled controls are exempt, as WCAG allows.
- **Accessible names:** every link, button, field and focusable element has a name, from `aria-label`, `aria-labelledby`, a `<label>`, a title or its text. A placeholder alone does not count.
- **Dead controls:** an enabled button has a click handler or submits a form, and no link points to `#` or to an empty href. This runs on every view, placeholders included. A handler alone proves little, so a separate test also clicks every enabled button on the placeholder screens, AI and Settings, and fails if nothing changes.
- **Touch targets (390 and 768 px, coarse pointer):** every enabled control, or its label or hit area, is at least 44 px tall. Inline links inside a sentence are exempt.
- **Focus (1440 and 390 px, light and dark):** Tab moves through the whole page from the top. Each stop is visible and shows a focus ring of at least 2 px.
- **Modals:** in the add-task drawer and the mobile menu, Tab stays inside the dialog, every stop shows a focus ring, and Escape closes it and returns focus to the button that opened it. While a modal is open, only the dialog is audited, because the page behind it is inert.

A self-test runs the audit on a deliberately broken page and expects every rule to fail.

[`acceptance-keyboard-live.spec.ts`](../../../tests/e2e/acceptance-keyboard-live.spec.ts) completes four flows with the keyboard only:

1. **Manual capture:** skip link, Add task, save, complete the task, open Matrix.
2. **Classification clarification:** give an unclear task a quadrant in Matrix, keep focus on it, undo. This is the manual path. The AI clarification on `/ai` is not shipped; that page is a placeholder.
3. **Plan review:** choose a range, generate, deselect one change, apply the rest.
4. **Voice preview:** record, check the transcript, preview and confirm. The audio and provider are local fixtures.

## Defects found and fixed

All fixes use existing tokens and sizes. No token, product rule, API, schema or dependency changed.

| # | Defect | Where | Fix |
|---|---|---|---|
| 1 | On touch devices, `.pp-input` stayed 40 px tall instead of 44 px. The base `.pp-input` rule came after the coarse-pointer rule and overrode it (account and onboarding fields). | `apps/web/src/styles/components.css` | The coarse-pointer rule now comes after the base input and navigation rules. The DC-004 component reference was regenerated with `scripts/build-reference.mjs`. |
| 2 | Navigation items in the mobile menu were 40 px tall on touch devices. | `components.css` | Added `.pp-nav-item { min-height: 44px }` to the coarse-pointer rule. |
| 3 | Task title links in Matrix rows and Schedule blocks had a hit area only as tall as their text. | `features/matrix/matrix.css`, `features/planner/planner.css` | On coarse pointers the title link is a flex box at least 44 px tall. |
| 4 | The workspace summary links (Needs clarification, Open schedule) were standalone targets under 44 px. | `features/tasks/tasks.css` | On coarse pointers they are at least 44 px tall. |
| 5 | The Plan Pal home link on the sign-in, sign-up and reset screens was 36 px tall. | `styles/identity.css` | On coarse pointers it is at least 44 px tall. |
| 6 | `<summary>` disclosure controls (New list, Manage list, Reason codes) had no visible focus ring. | `styles/base.css` | Added `summary:focus-visible` to the shared 2 px focus-ring rule. |
| 7 | After a route change, focus stayed on the navigation link when the page loaded data first (Matrix, Schedule, Plan, Task detail). The heading did not exist when the shell tried to focus it. | `components/AppShell.tsx` | The shell still focuses the heading after one frame. If no heading exists yet, it focuses the heading when it appears, within 10 seconds, unless the user has already moved focus. |
| 8 | At 768 px with a touch pointer, the skip link (42 px), search button (40 px) and avatar (34 px) were under 44 px. | `styles/shell.css` | On coarse pointers they are at least 44 px. |
| 9 | After moving a task in Matrix, focus was lost to the page body. | `features/matrix/MatrixPage.tsx` | Focus returns to the moved task's quadrant field. |
| 10 | After generating or applying a plan, focus was lost because the step was replaced. | `features/plan/PlanReviewPage.tsx` | Focus moves to the heading of the new step. |
| 11 | "Try again" on Plans was enabled but did nothing. | `features/RoutePage.tsx` | It is disabled unless an error or offline state is shown. |
| 12 | On touch screens, each change in the plan proposal had a 24 px tap target. The audit did not open that state. | `features/plan/plan.css` | On coarse pointers the label is at least 44 px tall. |

Differences from the DC-005 boards that were also fixed (logo, "Needs clarification" label, underlined button links, readable evidence names, quadrant meanings, round radio buttons, centred sign-in logo) are listed in the [board comparison](board-comparison.md).

## Results

The final audit report is [`docs/evidence/dc028/audit.json`](../../evidence/dc028/audit.json). It contains the issue list and the number of controls and focus stops for each view. [Verification](../../evidence/dc028/verification.json) has the run results.

## Shared decisions for review (C, PO)

1. **768 px keeps the full sidebar.** Section 7 says the tablet sidebar is "collapsible". The shell from DC-006 collapses it below 768 px only. At 768 px the 224 px sidebar and the list fit without overflow or clipping, so the layout was not changed. Collapsing at 768 px would be a layout change outside this ticket.
2. **Touch-target rule on the web.** The audit applies the DC-004 rule, "coarse pointers get 44px minimum on web", under touch emulation at 390 and 768 px. Desktop pointers keep 40 px controls, as section 7 specifies.
3. **Placeholder screens.** Plans, billing, wallet, referrals, templates, institution, privacy and help are still placeholder states from DC-006, and users can reach them from the sidebar. Every check runs on them, including labels and dead controls. Features that do not exist yet cannot be accepted here.
4. **Native clients.** Section 16 applies DC-028 to iOS and Android as well, but this repository has no native client. Proposal: move the native check to DC-053, which already covers accessibility on real devices. C and the PO confirm.

Decisions 1 and 2 are recorded on the [PO review page](po-review.md) and are still open.

## Not covered

- **PO review is still missing.** DC-028 cannot be accepted without it. The [PO review page](po-review.md) is ready to fill in. The three-user usability observation in section 12 has not happened either.
- The [board comparison](board-comparison.md) was made by eye and covers the default state of each view, not all 111 board states.
- The real 200% zoom run needs a full Chrome window, so it is opt-in (`ACCEPTANCE_REAL_ZOOM=1`) and is skipped in CI. It leaves out the three signed-out views, which only the 720 px run covers. Text-only scaling was not tested.
- No screen reader, physical phone, Safari, Firefox or native client was tested.
- The audit checks a subset of WCAG 2.2 AA. It does not replace a full axe or manual audit.
