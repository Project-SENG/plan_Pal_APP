# DC-072 template catalog runbook

Template packs are reviewed data, not code. They live in `config/templates/<slug>/v<N>.json` and ship with the API build. The API loads and validates the whole catalog at start-up: if any manifest is malformed, or any published version has changed, the API refuses to start, so a bad pack never reaches users.

## Files

| Path | What it is |
|---|---|
| `config/templates/<slug>/v<N>.json` | One version of one pack (format `planpal-template/1`). The folder is the slug; the file name is the version. |
| `config/templates/catalog.lock.json` | Content history: the SHA-256 of every published version's canonical JSON. Append-only. |
| `apps/api/src/modules/templates/manifest.ts` | The manifest schema and the text rules. |
| `apps/api/src/modules/templates/catalog.ts` | Loading, the lock check and the date math. |
| `scripts/templates/catalog.mjs` | `templates:check` and `templates:lock`. |

## What a manifest may contain

Only the fields in the schema. Unknown fields are refused at every level, so a manifest cannot carry scripts, hooks, URLs or anything the API would run. Text fields refuse markup (`<`, `>`), backticks, template syntax (`{{`, `${`, `{%`), `javascript:`/`data:`/`vbscript:`/`file:` schemes and control characters (notes may contain line breaks). A pack has 1–30 tasks; due dates are a day offset (0–90) from the start date the person chooses plus a local `HH:MM` time; durations are 15–480 minutes. A file is at most 64 KB.

## Change a pack

1. Never edit a published `v<N>.json`. Copy it to `v<N+1>.json`, keep the same `id` and `slug`, raise `version`, set `published` and write what changed in `changes`.
2. `npm run templates:check` — it lists every problem and names the file and field.
3. `npm run templates:lock` — adds the new version's hash to `catalog.lock.json`. It refuses if a published version's content changed.
4. Commit the new file and the lock change together. CI runs `templates:check` and `test:templates:db`.

The catalog shows the latest version; earlier versions stay importable by number and appear in `GET /templates/{id}` as history. People who imported an earlier version keep their tasks; nothing is changed retroactively.

## Add a pack

Create `config/templates/<new-slug>/v1.json` with a new random UUID as `id` (an id must never be reused, even after a pack is retired), then run `templates:check` and `templates:lock`.

## Retire a pack

There is no unpublish. To stop offering a pack, remove its folder and its lock entries in one reviewed change; past imports remain in `template_imports` (with the template id and version) and the tasks they created are ordinary tasks.

## Paid packs

`access: "paid"` packs are shown as locked and refused with `403 TEMPLATE_PACK_NOT_OWNED` for accounts that do not own them. Since DC-073 ownership is a verified non-consumable store purchase of that pack; a paid plan or bought AI units do not unlock it (see `template-ownership.md`; before DC-073 this was `429 QUOTA_EXHAUSTED` for accounts without a paid plan). Every shipped pack is `free`, as screen spec §11 requires ("All templates free. No locked cards"). Publishing a paid pack needs a joint product decision first.

## Import behaviour (support answers)

- Preview never writes. Import creates all tasks and the import record in one transaction, or nothing.
- A retried request with the same idempotency key returns the same import; it never creates a second set.
- Importing a pack already imported needs a confirmation ("Add another copy"); the copy goes into a new list with a numbered name such as "Exam preparation (2)".
- Imported tasks are not sent to AI classification (no provider cost) and are fully editable.
- Undo removes only imported tasks nobody has changed yet (still version 1, open, unscheduled, never classified); changed ones are kept and counted. A list created by the import is removed only when it ends up empty.
- Account erasure removes `template_imports` with the profile (cascade).

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| API exits at start with `Invalid template catalog` | A manifest is invalid or a published version changed. | Run `npm run templates:check`; restore the published file and publish a new version instead. |
| `<slug>@<N>: not published in catalog.lock.json` | A new version was added without locking. | `npm run templates:lock`. |
| Person says the date is wrong | Dates use the profile time zone; a time skipped by a daylight saving change moves to the next valid quarter hour. | Check `GET /me` time zone. |
