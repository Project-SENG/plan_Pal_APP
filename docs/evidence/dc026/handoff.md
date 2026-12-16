# DC-026 — Planner invariant and race verification

Plan Pal Complete Product Delivery Specification v1.0, Sections 3–8 and the Section 12 planner correctness gate. Group B implements and Group A reviews. Outcome: automated tests show that plans stay feasible and that writes stay transactionally safe across generated and adversarial schedules.

The repository is plan_Pal_APP on `arda-dc-026`, based on `72230c5606b6ffc6c941887bf0f04463e58dcace` (`arda-dc-022` with DC-022 and DC-023; DC-014 to DC-019 come from main). [Verification](verification.json) lists the tested commit, changed files, commands, logs and results. This ticket adds tests only. It changes no production code, contract, migration, dependency or visual token. The upstream inputs are the DC-016 planner (`packages/domain/planner`), DC-017 apply (`apply-plan.ts`), DC-015 manual schedule writes, DC-014 availability, DC-022 command confirmation and the DC-002 schema.

## What was added

- `tests/fixtures/planner/scenarios.mjs` generates seeded scenarios with mulberry32 and never calls `Math.random`. Each scenario has availability windows (some adjacent, some crossing the range edges, sometimes none) and open tasks. Tasks cover Q1 to Q4, unclassified tasks, missing durations, deadlines inside and outside the range, and `created_at` ties. Scenarios also have saved auto, manual and locked blocks, including blocks of completed tasks, plus a planning gap from 0 to 60 minutes. `now` falls before or inside the range. Include flags and replan selections vary. Some cases add the same microsecond offset to every timestamp, which keeps PostgreSQL's microsecond precision in play but shifts the whole case together. The precision edges (1 µs short of a gap or a deadline) are tested by the adversarial cases. A failing case reports its seed, and `generateScenario(seed)` rebuilds the same input.
- `tests/planner/invariants.test.mjs` (pure, part of `npm test`) runs 600 seeds by default. `PLANNER_PROPERTY_CASES` raises the count.
  - Every Section 5.1 and Section 12 invariant is checked on each output. A placement belongs to a supplied task, and each task gets at most one placement, whose ID is the task ID. The task is classified, its quadrant is included and the block length equals its duration. The block lies inside the range, starts no earlier than now and fits inside exactly one window. It ends by the deadline. It does not overlap any saved block of another task, deselectable moves included, or any other placement. It keeps the configured gap inside the same window. Locked, manual and unselected saved blocks never move. Every open task is placed, listed as unplaced with an explanation, or keeps its block. `unchanged_blocks` holds exactly the blocks that are not replaced.
  - An independent reference model must produce identical output for every seed. Instead of the production sweep, it enumerates candidate starts: the window or floor start, or a busy interval's end plus the gap. It must match placements, unplaced reasons and warnings.
  - Same inputs give byte-identical proposals across repeated runs and shuffled input order.
  - A coverage check requires all six unplaced reasons, replans, kept protected blocks, adjacent windows and plan-now floors to appear.
  - Eight adversarial cases cover these edges: tasks in two touching windows (current behaviour, decision pending, see Shared decisions); a slot one microsecond short of the gap; a deadline equal to the end, and one microsecond earlier; a deselectable move that keeps its slot reserved; blocks touching a window edge; nested and straddling blocks; a replan that cannot move; and a `now` after the range.
  - `regressions.json` holds input fixtures for defects, replayed against the reference model. It is empty because DC-026 found no planner defect. Add a fixture for every future defect, in the format in `tests/fixtures/planner/README.md`.
- `tests/planner-race-db/invariants.test.mjs` (`npm run test:planner-race:db`, added to CI after DC-022) runs on a disposable migrated database. It uses **two API instances with separate connection pools** and a third connection that holds the owner lock. Only PostgreSQL can serialize these requests, not a process-local mutex. Each lock-held race queues its requests in a **fixed order**: a request starts only once the previous one is waiting, and PostgreSQL grants the row lock first-in, first-out. **Every race runs once per order and asserts the exact outcome of each order**, so both interleavings are proven on every run.

## PostgreSQL proofs

[Verbose log](logs/test-planner-race-db.log). After the pre-review fix, the six lock-held races run in both orders (40 tests).

| Group | Test | Proof |
|---|---|---|
| Generated | 12 seeds | The scenario is built through `/availability`, `/tasks` and `/tasks/:id/priority`, plus SQL for saved blocks and completed tasks. `POST /plans` must equal the pure `plan()` over the same snapshot for placements, unplaced tasks, warnings and unchanged blocks. A second call gives the same placements. A random subset is applied. Saved blocks match the selection, and deselected or untouched blocks are byte-identical. The schedule version advances by exactly one when the selection is not empty. SQL checks then find no overlap, every block inside exactly one window, an owned task behind every block and one block per task. Applied blocks are auto, unlocked, of the right length, on time and outside the gap of every block in their window. A second owner with overlapping times stays byte-identical. |
| Race | apply vs manual move | A queued `PATCH /schedule/:id` moving into a placement slot races the apply on the other instance. Apply first: apply 200 + move 409 VERSION_CONFLICT. Move first: move 200 + apply 409 STALE_PROPOSAL with no execution record. |
| Race | apply vs duration growth | Apply first: the growth fails with 409 TIME_CONFLICT, leaving task duration, task version and block untouched. Growth first: it resizes task and block together and the apply fails with STALE_PROPOSAL. |
| Race | apply vs window removal | Apply first: the delete fails with 409 TIME_CONFLICT (occupied). Delete first: it returns 204 and the apply fails with STALE_PROPOSAL and writes no block. |
| Race | two proposals | Two identical proposals from the same snapshot are applied concurrently with different keys. The proposal queued first commits (200) and the other gets STALE_PROPOSAL, with one batch saved; checked in both orders. |
| Race | apply vs command confirm | A DC-022 `schedule` draft for an overlapping slot is confirmed against the apply. Apply first: the draft stays unconsumed with no record (409 VERSION_CONFLICT). Confirm first: the command block alone is saved. |
| Race | eight-way fan-out | Four retries with one key and four competing keys are split across instances. Shared key first: four equal 200 replays. A competing key first: it alone gets 200. STALE_PROPOSAL for the rest; one record, one schedule step. |
| Race | unsynchronized mix | 4 rounds without the lock harness run 6 concurrent requests each: 2 proposals, a retry, a manual create, a resize and a window delete. No request returns 5xx. At most one proposal commits. The final schedule version equals the start plus the number of committed writes, so no update is lost or doubled. The SQL invariants hold. |
| Failed batch | 9 perturbations | In a 5-placement batch, each perturbation makes the apply fail with the expected code: a late deadline, a raw block in the last slot, a larger gap, a shrunk window, a priority change, a duration change, a completed task, a new task or a new window. All 11 owner tables (profile, tasks, classifications, history, inputs, availability, blocks, proposals, records, drafts, jobs) are byte-identical afterwards. The same key then applies a fresh proposal. |
| Failed batch | pre-checks | Foreign owner 404, wrong version 409, unknown or duplicate selection 422 and expiry 409 leave all tables unchanged. |
| Failed batch | record failure | A temporary CHECK rejects the execution record after all 5 block writes. The response is 422 (CHECK maps to VALIDATION_ERROR, as in DC-022 test 15), all tables are unchanged and zero blocks exist. After the constraint is dropped, the same key applies 5 blocks. |
| Expiry | TTL | An apply 1 ms before expiry succeeds and an apply at expiry fails with EXPIRED_PROPOSAL. A replay one hour later returns the original. A new key on the expired proposal still fails. |
| Duration | resize | On an applied block, growth that overlaps, leaves the window or ends after the deadline returns 409 TIME_CONFLICT with all tables byte-identical. Shrinking updates task and block together with one schedule step. |
| Duration | between preview and apply | A duration edit rejects the whole batch, even with only the unchanged task selected. A new plan then uses the new length. |
| Retry | lost response | Three retries sent concurrently to both instances return the identical result with one record and no duplicate block. |

The unchanged DC-014, DC-015, DC-016, DC-017 and DC-022 suites also pass at the tested commit (see verification).

## Pre-review fixes (requested by C in pre-review)

| # | Finding | Fix | Proof |
|---|---|---|---|
| 1 | Each lock-held race accepted "either A or B wins", and which one won varied from run to run. So a single run proved only one interleaving per race, chosen at random, and a bug in the other order passed in some runs | `race()` now queues requests in a **fixed order** (each starts once the previous one is waiting; PostgreSQL grants the row lock first-in, first-out). Each of the 6 races runs **once per order** and asserts that order's exact result | [race order log](logs/pre-review-race-order-sandbox.log): with the original harness, an occupied-window-delete bug and an overlap bug were each caught in only 2 of 3 runs. The ordered harness caught them, and Arda's schedule-version mutant, in its single run, naming the order. Stable in 6 consecutive runs. [Full suite](logs/pre-review-race-db-sandbox.log): 40 passed |
| 2 | Tasks in two touching availability windows get no gap, pinned without a decision | Recorded under Shared decisions; the test is renamed "current behaviour, decision pending" | [properties log](logs/pre-review-planner-properties-sandbox.log): 12 passed |
| 3 | Tested commit `72c8e68` is not head `6806b06` | Checked: `git diff --stat 72c8e68 6806b06` lists only `docs/evidence/dc026/*` (21 files) | — |
| 4 | Against `main` the branch shows 147 files (it carries DC-021 to DC-023) | PR base: `arda-dc-022`, or rebase once DC-021 to DC-023 are on `main` | — |
| n | Microsecond offset wording; the retry test's name; reference-model limitation; no fixture format; CHECK → 422 | Wording corrected; test renamed; Limitations line added; `tests/fixtures/planner/README.md` added. The fixture comparison also had to be made JSON-safe, because microseconds are BigInt and a written-out expectation could never match. CHECK → 422 is DC-022 production behaviour, so it is recorded under Shared decisions; DC-026 changes no production code | Race order log, part 4: both fixture formats pass and a wrong expectation fails |

These sandbox runs used Node 22 (the project uses Node 24), so **re-run `npm run test:planner-race:db` and `npx vitest run tests/planner` on the team setup** and refresh `verification.json` (tested commit) and the main logs.

## Mutation checks

These checks show that the suites detect real faults. Each mutant was temporary, and the source was restored with `git checkout` afterwards.

- [Planner](logs/mutation-planner.log). The property suite caught all 4 mutants: gap ignored (5 failures), deadline tolerance of one minute (1), window-edge block not skipped (3), and an unselected auto block moved (2).
- [Apply](logs/mutation-apply.log). Removing the schedule-version recheck failed the two-proposal and fan-out races. Removing the gap conflict query failed the raw-block and larger-gap batches.

## Findings

- **No product defect found.** The 600-seed default run passed. These local runs passed too but were not kept as logs: 20,000 pure seeds, and 40 database seeds with `PLANNER_DB_CASES=40` (41 selected tests passed in 301 s). `regressions.json` therefore holds no entries.
- Seed 901164 clarified a behavior, which is now pinned as an adversarial case. If a selected replan finds no feasible slot, the planner keeps the saved block in `unchanged_blocks` and also lists the task in `unplaced` with its reason. This matches Section 5.1 (existing blocks are preserved) and step 6 (honest reasons). The invariant allows the double listing only for selected replans.
- Test harness note: `plan_proposals.placements` is JSONB, so stored key order differs from the planner's object order. The comparison is structural, and values and order are identical.

## Shared decisions for review

- **Resize and the planning gap (open, no change made).** Section 5.1 says a block "must fit entirely within one available interval, including a configurable gap after another task". Section 8 says a duration update succeeds "if the new block fits". Today `resizeBlock` checks window, overlap and deadline but not the gap, as do DC-015 manual writes. A resized auto block can therefore end closer than the gap to its neighbor. DC-026 checks the gap only for blocks the planner writes. The team must decide whether to keep this or enforce the gap on resize. Enforcing it would change DC-015 or DC-008 behavior and needs its own ticket.
- The database gap invariant applies to planner-written blocks only. Manual and command blocks are user-placed and are not gap-bound under the current DC-015 rules.
- **Gap between touching windows (open, no change made; raised in pre-review).** The planner applies the gap inside one window only. With availability 09:00-12:00 and 12:00-15:00, two tasks can run back to back at 12:00 with no break, even with a 10-minute gap. So whether a user gets a break depends on how their availability is split. The adversarial test pins today's behaviour and is named as pending. The options are to merge touching windows before planning, or to apply the gap across touching windows. Either changes DC-016 behaviour and needs its own ticket.
- **A database constraint failure is reported as 422 VALIDATION_ERROR (open, no change made; raised in pre-review).** The record-failure test forces a CHECK violation after all block writes. The batch rolls back correctly, but the client gets 422 VALIDATION_ERROR, a client error, for what is a server-side failure. This follows the existing DC-022 error mapping (DC-022 test 15). DC-026 changes no production code, so it is recorded here. The team should decide whether an unexpected constraint violation should map to a 500-class error instead.

## Limitations and next action

- Seed counts are bounded for CI time: 600 pure, 12 database, and 4 unsynchronized rounds. The new database suite adds about 3 minutes to CI. Larger runs use `PLANNER_PROPERTY_CASES` and `PLANNER_DB_CASES`.
- The two API instances run in one Node process with separate pools and connections. They prove that serialization happens in the database, but they are not separate hosts.
- The unsynchronized round is nondeterministic by design. The lock-held races cover both interleavings deterministically, because each runs once per order, and the free round checks invariants under whatever order occurs.
- The reference model searches differently from production (candidate starts instead of a sweep), but it copies the production rules: sort keys, which unplaced reason wins, and warning text. It therefore catches search bugs, not rule bugs. The direct invariant checks cover feasibility independently of both.
- Proposal expiry uses the API clock, which DC-017 injects in tests. Clock skew between instances is not tested.
- E2E was not run because no UI or route changed.
- Next action: Group A review. Record the resize-gap, touching-window gap and constraint-error decisions.
