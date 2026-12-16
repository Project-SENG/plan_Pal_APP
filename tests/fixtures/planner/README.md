# Planner regression fixtures (DC-026)

`regressions.json` holds one entry for every planner defect found, so the defect can never come back.
DC-026 found no defect, so the list is empty. `tests/planner/invariants.test.mjs` replays every entry:
it runs the planner, checks all Section 5.1 invariants, and compares the result with `expected`.

Entry format:

```json
{
  "name": "short description of the defect, the ticket and the seed that found it",
  "input": {
    "from": "2099-01-05T08:00:00.000000Z",
    "to": "2099-01-05T18:00:00.000000Z",
    "now": "2099-01-05T07:00:00.000000Z",
    "gapMinutes": 10,
    "include_Q3": false,
    "include_Q4": false,
    "replan_task_ids": [],
    "tasks": [{ "id": "a", "quadrant": "Q1", "duration_minutes": 30, "due_at": null, "created_at": "2099-01-01T00:00:00.000000Z" }],
    "availability": [{ "start_at": "2099-01-05T08:00:00.000000Z", "end_at": "2099-01-05T18:00:00.000000Z" }],
    "blocks": []
  },
  "expected": "reference"
}
```

- `input` is exactly the `plan()` input. Fields left out take the defaults used by the adversarial cases.
  For a generated case, `plannerInput(generateScenario(seed))` gives the input to paste.
- `expected` is `"reference"` (the result must equal the independent reference model), or the exact
  `{ placements: [{ task_id, start, end }], unplaced: [{ task_id, reason }], warnings: [] }` summary,
  with `start` and `end` as microseconds since 1970 written as decimal strings (for example
  `"4071283200000000"` is 2099-01-05T08:00:00Z), when the reference model itself was wrong.
