/**
 * DC-051 expand/contract rule, without a database. The CURRENT contract must be an expansion of the contract the
 * previous supported build was made against, and must still carry every response field that build reads.
 * The negative cases prove the check fails for a removed field, a retyped field, a newly required request field and
 * a contracting migration, so a green result means something.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { contractBundle, operations } from '../../packages/contracts/src/definitions.mjs';
import { checkReadsAgainstContract, checkReadsAgainstValue, diffContracts, lintMigration, migrationChecksum, schemaPath } from '../../scripts/compat/lib.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (file) => JSON.parse(readFileSync(new URL(`./previous-build/${file}`, import.meta.url), 'utf8'));
const frozen = read('contract.frozen.json');
const profile = read('client-reads.json');
const current = {
  operations: operations.map(({ method, path, operationId, request, response, status }) => ({ method, path, operationId, request, response, status })),
  defs: contractBundle.$defs,
};
const clone = (value) => structuredClone(value);

describe('the current contract expands the previous supported build contract', () => {
  it('has no removed or retyped field, no new required request field and no lost operation', () => {
    expect(diffContracts(frozen, current)).toEqual([]);
  });

  it('still carries every response field the previous build reads, with the kind it expects', () => {
    expect(checkReadsAgainstContract(profile, current)).toEqual([]);
    expect(Object.keys(profile.operations).length).toBeGreaterThanOrEqual(15);
  });

  it('every operation the profile names exists in the frozen contract too (the profile is not stale)', () => {
    for (const id of Object.keys(profile.operations)) expect(frozen.operations.some((op) => op.operationId === id), id).toBe(true);
    expect(checkReadsAgainstContract(profile, frozen)).toEqual([]);
  });
});

describe('the check fails when the rule is broken', () => {
  it('a response field the previous build reads is removed', () => {
    const broken = clone(current);
    delete broken.defs.Task.properties.title;
    broken.defs.Task.required = broken.defs.Task.required.filter((name) => name !== 'title');
    expect(checkReadsAgainstContract(profile, broken)).toContain('createTask: field "title" was removed');
    expect(diffContracts(frozen, broken)).toContain('Task.title: field removed');
  });

  it('a response field is retyped', () => {
    const broken = clone(current);
    broken.defs.Task.properties.version = { type: 'string' };
    expect(checkReadsAgainstContract(profile, broken).some((line) => line.startsWith('createTask: field "version" is now string'))).toBe(true);
    expect(diffContracts(frozen, broken).some((line) => line.startsWith('Task.version: type changed'))).toBe(true);
  });

  it('a nullable response field turns non-null-only or a required one turns optional', () => {
    const broken = clone(current);
    broken.defs.Task.required = broken.defs.Task.required.filter((name) => name !== 'id');
    expect(checkReadsAgainstContract(profile, broken)).toContain('createTask: field "id" is no longer always present');
    expect(diffContracts(frozen, broken)).toContain('Task.id: required response field became optional');
  });

  it('a response enum loses a value', () => {
    const broken = clone(current);
    broken.defs.Task.properties.status = { enum: ['open'] };
    expect(diffContracts(frozen, broken).some((line) => line.includes('enum value(s) removed: completed'))).toBe(true);
  });

  it('a request gains a REQUIRED field, or an optional request field becomes required', () => {
    const broken = clone(current);
    broken.defs.TaskCreate.properties.priority_note = { type: 'string' };
    broken.defs.TaskCreate.required = [...broken.defs.TaskCreate.required, 'priority_note'];
    broken.defs.TaskPatch.required = [...broken.defs.TaskPatch.required, 'notes'];
    const problems = diffContracts(frozen, broken);
    expect(problems).toContain('TaskCreate.priority_note: new REQUIRED request field');
    expect(problems).toContain('TaskPatch.notes: request field became required');
  });

  it('adding an OPTIONAL request field and a response field is allowed', () => {
    const expanded = clone(current);
    expanded.defs.TaskCreate.properties.color = { type: 'string' };
    expanded.defs.Task.properties.color = { type: 'string' };
    expect(diffContracts(frozen, expanded)).toEqual([]);
    expect(checkReadsAgainstContract(profile, expanded)).toEqual([]);
  });

  it('an operation is removed or its success status changes', () => {
    const broken = clone(current);
    broken.operations = broken.operations.filter((op) => op.operationId !== 'confirmCommand');
    broken.operations.find((op) => op.operationId === 'createTask').status = 200;
    const problems = diffContracts(frozen, broken);
    expect(problems).toContain('confirmCommand: operation removed');
    expect(problems.some((line) => line.startsWith('createTask: status changed'))).toBe(true);
  });
});

describe('a renamed schema is compared by content, not by name', () => {
  // DC-039 renamed TaskCreate to TaskCreateRequest when it added an optional idempotency_key. The old name is gone from the
  // current contract here, as it can be after a real rename.
  const renamed = (change) => {
    const next = clone(current);
    next.defs.TaskCreateRequest = clone(frozen.defs.TaskCreate);
    delete next.defs.TaskCreate;
    next.operations.find((op) => op.operationId === 'createTask').request = 'TaskCreateRequest';
    change?.(next.defs.TaskCreateRequest, next);
    return next;
  };

  it('the real contract renamed it and still passes', () => {
    expect(frozen.operations.find((op) => op.operationId === 'createTask').request).not.toBe(current.operations.find((op) => op.operationId === 'createTask').request);
    expect(diffContracts(frozen, current)).toEqual([]);
  });

  it('a rename with identical fields passes', () => {
    expect(diffContracts(frozen, renamed())).toEqual([]);
  });

  it('a rename that adds an OPTIONAL field passes', () => {
    expect(diffContracts(frozen, renamed((schema) => { schema.properties.idempotency_key = { type: 'string' }; }))).toEqual([]);
  });

  it('a rename that adds a REQUIRED field fails', () => {
    const problems = diffContracts(frozen, renamed((schema) => {
      schema.properties.idempotency_key = { type: 'string' };
      schema.required = [...schema.required, 'idempotency_key'];
    }));
    expect(problems.some((line) => line.includes('TaskCreate -> TaskCreateRequest') && line.endsWith('.idempotency_key: new REQUIRED request field'))).toBe(true);
  });

  it('a rename that makes an optional field required fails', () => {
    const problems = diffContracts(frozen, renamed((schema) => { schema.required = [...schema.required, 'notes']; }));
    expect(problems.some((line) => line.endsWith('.notes: request field became required'))).toBe(true);
  });

  it('a rename that removes a field fails', () => {
    const problems = diffContracts(frozen, renamed((schema) => { delete schema.properties.notes; }));
    expect(problems.some((line) => line.includes('TaskCreate -> TaskCreateRequest') && line.endsWith('.notes: field removed'))).toBe(true);
  });

  it('a rename that retypes a field fails', () => {
    const problems = diffContracts(frozen, renamed((schema) => { schema.properties.title = { type: 'integer' }; }));
    expect(problems.some((line) => line.includes('.title: type changed'))).toBe(true);
  });

  it('a renamed RESPONSE schema is compared the same way', () => {
    const rename = (change) => {
      const next = clone(current);
      next.defs.TaskView = clone(next.defs.Task);
      delete next.defs.Task;
      next.operations.find((op) => op.operationId === 'createTask').response = 'TaskView';
      change?.(next.defs.TaskView);
      return next;
    };
    const problems = (change) => diffContracts(frozen, rename(change)).filter((line) => line.includes('Task -> TaskView'));
    expect(problems()).toEqual([]);
    expect(problems((schema) => { delete schema.properties.title; }).some((line) => line.endsWith('.title: field removed'))).toBe(true);
  });

  it('a request or response that appears or disappears is still reported', () => {
    const next = clone(current);
    next.operations.find((op) => op.operationId === 'createTask').request = null;
    expect(diffContracts(frozen, next)).toContain('createTask: request changed from TaskCreate to none');
  });
});

describe('response bodies are checked against the same profile', () => {
  const task = { id: 'a', owner_id: 'o', version: 1, title: 't', notes: '', duration_minutes: null, due_at: null, goal_id: null, consequence: null, list_id: 'l', status: 'open', classification_status: 'manual_required', created_at: 'x', updated_at: 'y' };
  it('accepts a complete body and reports a missing or retyped field', () => {
    expect(checkReadsAgainstValue(profile.operations.createTask.reads, task)).toEqual([]);
    const withoutTitle = { ...task };
    delete withoutTitle.title;
    expect(checkReadsAgainstValue(profile.operations.createTask.reads, withoutTitle)).toContain('response: field "title" is missing');
    expect(checkReadsAgainstValue(profile.operations.createTask.reads, { ...task, version: '1' })[0]).toContain('field "version" is string');
  });
  it('walks arrays and tolerates fields the build marks optional', () => {
    const reads = profile.operations.listTasks.reads;
    expect(checkReadsAgainstValue(reads, { items: [task, task], nextCursor: null })).toEqual([]);
    expect(checkReadsAgainstValue(reads, { items: [task] })).toEqual([]);
    expect(checkReadsAgainstValue(reads, { items: [{ ...task, id: 5 }], nextCursor: null })[0]).toContain('"items[].id" is number');
  });
  it('schemaPath finds nested kinds and reports a missing path as null', () => {
    expect(schemaPath(current.defs, 'TaskPage', 'items[].title').kinds).toEqual(new Set(['string']));
    expect(schemaPath(current.defs, 'TaskPage', 'items[].nope')).toBeNull();
  });
});

describe('migrations', () => {
  const files = readdirSync(`${root}db/migrations`).filter((file) => /^\d{3}_[a-z0-9_]+\.sql$/.test(file)).sort();
  const sql = (file) => readFileSync(`${root}db/migrations/${file}`, 'utf8');

  it('migrations the previous build shipped with are unchanged and still present', () => {
    for (const entry of read('migrations.frozen.json').migrations) {
      expect(files, entry.file).toContain(entry.file);
      expect(migrationChecksum(sql(entry.file)), entry.file).toBe(entry.sha256);
    }
  });

  it('every migration added since is expand-only', () => {
    const known = new Set(read('migrations.frozen.json').migrations.map((entry) => entry.file));
    for (const file of files.filter((name) => !known.has(name))) expect(lintMigration(file, sql(file)), file).toEqual([]);
  });

  it('flags contracting statements and accepts expanding ones', () => {
    const bad = {
      'drop column': 'ALTER TABLE tasks DROP COLUMN notes;',
      'drop table': 'DROP TABLE IF EXISTS command_drafts;',
      rename: 'ALTER TABLE tasks RENAME COLUMN title TO name;',
      retype: 'ALTER TABLE tasks ALTER COLUMN title TYPE text;',
      'set not null': 'ALTER TABLE tasks ALTER COLUMN notes SET NOT NULL;',
      'new not null column': 'ALTER TABLE execution_records ADD COLUMN color text NOT NULL;',
      'drop constraint': 'ALTER TABLE tasks DROP CONSTRAINT tasks_title_check;',
      'column on a whole-row table': 'ALTER TABLE tasks ADD COLUMN color text;',
      'column on a whole-row table (public.)': 'ALTER TABLE IF EXISTS public.classifications ADD COLUMN IF NOT EXISTS color text;',
    };
    for (const [name, text] of Object.entries(bad)) expect(lintMigration('009_x.sql', text).length, name).toBe(1);
    const good = [
      'ALTER TABLE execution_records ADD COLUMN color text;',
      "ALTER TABLE schedule_blocks ADD COLUMN IF NOT EXISTS color text NOT NULL DEFAULT 'none';",
      'CREATE TABLE labels (id uuid PRIMARY KEY);',
      'CREATE INDEX CONCURRENTLY labels_idx ON labels (id);',
      '-- DROP COLUMN is only discussed in this comment\nSELECT 1;',
    ];
    for (const text of good) expect(lintMigration('009_x.sql', text), text).toEqual([]);
    expect(lintMigration('009_x.sql', '-- contract-approved: DC-999\nALTER TABLE tasks DROP COLUMN notes;')).toEqual([]);
    expect(lintMigration('009_x.sql', '-- response-projection: DC-999\nALTER TABLE tasks ADD COLUMN color text;')).toEqual([]);
  });

  it('catches the equivalent spellings of a contracting or whole-row change', () => {
    const bad = {
      'ADD without COLUMN on a whole-row table': 'ALTER TABLE tasks ADD probe text;',
      'quoted table name': 'ALTER TABLE "tasks" ADD COLUMN probe text;',
      'DROP without COLUMN': 'ALTER TABLE tasks DROP notes;',
      'ADD without COLUMN, NOT NULL, no default': 'ALTER TABLE consents ADD probe text NOT NULL;',
      'quoted schema and table': 'ALTER TABLE "public"."tasks" ADD probe text;',
      'schema prefix': 'ALTER TABLE public.task_lists ADD COLUMN probe text;',
      'IF EXISTS and ONLY': 'ALTER TABLE IF EXISTS ONLY tasks ADD IF NOT EXISTS probe text;',
      'second action in one statement': 'ALTER TABLE tasks ADD CONSTRAINT tasks_x CHECK (true), ADD probe text;',
      'DROP in the second action': 'ALTER TABLE consents ADD COLUMN ok text, DROP probe;',
      'comma inside DEFAULT does not split': "ALTER TABLE consents ADD probe text NOT NULL CHECK (probe IN ('a','b'));",
      'DROP IF EXISTS without COLUMN': 'ALTER TABLE consents DROP IF EXISTS probe;',
      'rename without COLUMN': 'ALTER TABLE consents RENAME probe TO other;',
      'retype without COLUMN': 'ALTER TABLE consents ALTER probe TYPE bigint;',
      'SET NOT NULL without COLUMN': 'ALTER TABLE consents ALTER probe SET NOT NULL;',
      'mixed case and line breaks': 'alter table\n  Tasks\n  add\n  probe text',
    };
    for (const [name, text] of Object.entries(bad)) expect(lintMigration('009_x.sql', text).length, name).toBeGreaterThanOrEqual(1);
    const good = [
      'ALTER TABLE tasks ADD CONSTRAINT tasks_probe_check CHECK (title <> \'\');',
      'ALTER TABLE "tasks" ADD PRIMARY KEY (id);',
      'ALTER TABLE consents ADD FOREIGN KEY (owner_id) REFERENCES user_profiles(owner_id);',
      'ALTER TABLE consents ADD UNIQUE (owner_id);',
      'ALTER TABLE consents ADD probe text;',
      'ALTER TABLE "consents" ADD probe text NOT NULL DEFAULT \'x\';',
      'ALTER TABLE consents ADD probe text CHECK (probe IS NOT NULL);',
      'ALTER TABLE IF EXISTS public.schedule_blocks ADD COLUMN IF NOT EXISTS probe integer, ADD COLUMN other text;',
      'ALTER TABLE consents ALTER probe DROP NOT NULL;',
    ];
    for (const text of good) expect(lintMigration('009_x.sql', text), text).toEqual([]);
    expect(lintMigration('009_x.sql', '-- contract-approved: DC-999\nALTER TABLE tasks DROP notes;')).toEqual([]);
    expect(lintMigration('009_x.sql', '-- response-projection: DC-999\nALTER TABLE "tasks" ADD probe text;')).toEqual([]);
  });

  it('every migration in the repo (001 to 008 and later) lints clean', () => {
    expect(files.length).toBeGreaterThanOrEqual(8);
    for (const file of files) expect(lintMigration(file, sql(file)), file).toEqual([]);
  });

});
