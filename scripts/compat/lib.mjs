// DC-051: expand/contract checks shared by the compatibility tests and `npm run compat:check`.
// Pure functions, no dependencies. The frozen files they read describe the PREVIOUS supported build:
//   tests/compat/previous-build/contract.frozen.json   the API contract that build was made against
//   tests/compat/previous-build/client-reads.json      the response fields that build reads (from apps/mobile)
//   tests/compat/previous-build/migrations.frozen.json the migrations that existed when it shipped
import { createHash } from 'node:crypto';

// ---- reading a JSON Schema the way a client would ---------------------------------------------

const deref = (defs, node) => {
  let current = node;
  while (current && current.$ref) {
    const name = current.$ref.split('/').pop();
    current = defs[name];
    if (!current) throw new Error(`Unknown schema reference ${name}`);
  }
  return current;
};

/** Flattens $ref, anyOf, oneOf and allOf into the concrete schemas a value may match. */
export function concrete(defs, node, seen = new Set()) {
  const resolved = deref(defs, node);
  if (!resolved || seen.has(resolved)) return [];
  seen.add(resolved);
  const alternatives = [...(resolved.anyOf ?? []), ...(resolved.oneOf ?? [])];
  if (alternatives.length) return alternatives.flatMap((branch) => concrete(defs, branch, seen));
  // allOf adds constraints to this schema; it never replaces it.
  return [resolved, ...(resolved.allOf ?? []).flatMap((branch) => concrete(defs, branch, seen))];
}

const kindOf = (schema) => {
  if ('const' in schema) return schema.const === null ? 'null' : typeof schema.const;
  if (schema.enum) return [...new Set(schema.enum.map((value) => (value === null ? 'null' : typeof value)))];
  const type = schema.type;
  return (Array.isArray(type) ? type : [type ?? 'object']).map((item) => (item === 'integer' ? 'number' : item));
};

/**
 * The kinds a path can hold in a schema: { kinds: Set, required: boolean } or null when the path does not exist.
 * Paths: `a.b`, `items[].id` (`[]` steps into array items).
 */
export function schemaPath(defs, root, path) {
  let nodes = [{ node: { $ref: `#/$defs/${root}` }, required: true }];
  for (const step of path.split('.')) {
    const name = step.replace(/\[\]$/, '');
    const next = [];
    for (const { node } of nodes) {
      for (const schema of concrete(defs, node)) {
        const property = schema.properties?.[name];
        if (!property) continue;
        next.push({ node: property, required: Boolean(schema.required?.includes(name)) });
      }
    }
    if (!next.length) return null;
    nodes = step.endsWith('[]')
      ? next.flatMap(({ node, required }) => concrete(defs, node).filter((s) => kindOf(s).includes('array') && s.items).map((s) => ({ node: s.items, required })))
      : next;
    if (!nodes.length) return null;
  }
  const kinds = new Set();
  let required = true;
  for (const entry of nodes) {
    required &&= entry.required;
    for (const schema of concrete(defs, entry.node)) for (const kind of [kindOf(schema)].flat()) kinds.add(kind);
  }
  return { kinds, required };
}

/** "string|null" means a string or null; a trailing "?" means the client tolerates a missing field. */
export function parseExpectation(text) {
  const optional = text.endsWith('?');
  return { optional, kinds: new Set((optional ? text.slice(0, -1) : text).split('|')) };
}

/** Which operations' response schema name does the frozen/current contract use? */
const responseRoot = (contract, operationId) => contract.operations.find((op) => op.operationId === operationId)?.response ?? null;

/** Fails (returns messages) when a field the previous build reads is missing, retyped or no longer guaranteed. */
export function checkReadsAgainstContract(profile, contract) {
  const problems = [];
  for (const [operationId, spec] of Object.entries(profile.operations)) {
    const operation = contract.operations.find((op) => op.operationId === operationId);
    if (!operation) { problems.push(`${operationId}: the operation is gone`); continue; }
    const root = responseRoot(contract, operationId);
    if (!root && Object.keys(spec.reads).length) { problems.push(`${operationId}: the response schema is gone`); continue; }
    if (operation.status !== spec.status) problems.push(`${operationId}: success status changed from ${spec.status} to ${operation.status}`);
    for (const [path, text] of Object.entries(spec.reads)) {
      const expected = parseExpectation(text);
      const found = schemaPath(contract.defs, root, path);
      if (!found) { problems.push(`${operationId}: field "${path}" was removed`); continue; }
      const extra = [...found.kinds].filter((kind) => !expected.kinds.has(kind));
      if (extra.length) problems.push(`${operationId}: field "${path}" is now ${[...found.kinds].join('|')}, the previous build reads ${[...expected.kinds].join('|')}`);
      if (!expected.optional && !found.required) problems.push(`${operationId}: field "${path}" is no longer always present`);
    }
  }
  return problems;
}

/** Checks a real response body against what the previous build reads. */
export function checkReadsAgainstValue(reads, body, label = 'response') {
  const problems = [];
  const kindOfValue = (value) => (value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value);
  const collect = (values, step) => {
    const name = step.replace(/\[\]$/, '');
    const out = [];
    for (const value of values) {
      if (value === null || typeof value !== 'object') continue;
      if (!(name in value)) { out.push({ missing: true }); continue; }
      const child = value[name];
      if (step.endsWith('[]')) { if (Array.isArray(child)) out.push(...child.map((item) => ({ value: item }))); else out.push({ value: child, notArray: true }); } else out.push({ value: child });
    }
    return out;
  };
  for (const [path, text] of Object.entries(reads)) {
    const expected = parseExpectation(text);
    let level = [{ value: body }];
    let missing = false;
    for (const step of path.split('.')) {
      const next = collect(level.filter((entry) => !entry.missing).map((entry) => entry.value), step);
      if (next.some((entry) => entry.missing)) missing = true;
      level = next.filter((entry) => !entry.missing);
    }
    if (missing && !expected.optional) problems.push(`${label}: field "${path}" is missing`);
    for (const entry of level) {
      const kind = kindOfValue(entry.value);
      if (!expected.kinds.has(kind)) problems.push(`${label}: field "${path}" is ${kind}, the previous build reads ${[...expected.kinds].join('|')}`);
    }
  }
  return problems;
}

// ---- expand/contract diff between the frozen and the current contract -------------------------

const signature = (defs, node) => {
  const resolved = node?.$ref ? { ref: node.$ref.split('/').pop() } : node;
  if (resolved?.ref) return resolved.ref;
  const branches = [...(node.anyOf ?? []), ...(node.oneOf ?? [])];
  if (branches.length) return `any(${branches.map((branch) => signature(defs, branch)).sort().join(',')})`;
  if (node.enum) return 'enum';
  if ('const' in node) return `const:${typeof node.const}`;
  const type = Array.isArray(node.type) ? [...node.type].sort().join('|') : (node.type ?? 'object');
  return type === 'array' && node.items ? `array<${signature(defs, node.items)}>` : type;
};

const reachable = (defs, roots) => {
  const found = new Set();
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (typeof node.$ref === 'string') {
      const name = node.$ref.split('/').pop();
      if (!found.has(name)) { found.add(name); visit(defs[name]); }
    }
    Object.values(node).forEach(visit);
  };
  for (const root of roots) if (root) { found.add(root); visit(defs[root]); }
  return found;
};

/**
 * Rules while an older build is supported:
 *  - every operation keeps its method, path and success status;
 *  - a RESPONSE schema may gain fields, never lose or retype one, never lose a required one, and an enum only grows;
 *  - a REQUEST schema may gain OPTIONAL fields only, keeps every field and every enum value it accepted.
 * Returns messages; an empty list means the current contract is an expansion of the frozen one.
 */
export function diffContracts(frozen, current) {
  const problems = [];
  const renamed = new Set(); // old schema names whose content was compared with the renamed schema
  for (const old of frozen.operations) {
    const next = current.operations.find((op) => op.operationId === old.operationId);
    if (!next) { problems.push(`${old.operationId}: operation removed`); continue; }
    for (const key of ['method', 'path', 'status']) {
      if ((old[key] ?? null) !== (next[key] ?? null)) problems.push(`${old.operationId}: ${key} changed from ${old[key] ?? 'none'} to ${next[key] ?? 'none'}`);
    }
    // A schema may be renamed (for example TaskCreate -> TaskCreateRequest when an optional field is added). A rename alone
    // is not a break: compare the old and the new schema by content, with the same rules as for an unchanged name.
    for (const key of ['response', 'request']) {
      const before = old[key] ?? null;
      const after = next[key] ?? null;
      if (before === after) continue;
      if (!before || !after || !frozen.defs[before] || !current.defs[after]) {
        problems.push(`${old.operationId}: ${key} changed from ${before ?? 'none'} to ${after ?? 'none'}`);
        continue;
      }
      renamed.add(before);
      compareNode(`${old.operationId}.${key} (${before} -> ${after})`, frozen.defs[before], current.defs[after], key, frozen.defs, current.defs, problems);
    }
  }
  const responseSide = reachable(frozen.defs, frozen.operations.map((op) => op.response));
  const requestSide = reachable(frozen.defs, frozen.operations.map((op) => op.request));
  const sides = new Map();
  for (const name of responseSide) sides.set(name, 'response');
  for (const name of requestSide) sides.set(name, sides.has(name) ? 'both' : 'request');
  for (const [name, side] of sides) {
    const before = frozen.defs[name];
    const after = current.defs[name];
    if (!after) { if (!renamed.has(name)) problems.push(`${name}: schema removed`); continue; }
    compareNode(name, before, after, side, frozen.defs, current.defs, problems);
  }
  return problems;
}

function compareNode(where, before, after, side, oldDefs, newDefs, problems) {
  if (signature(oldDefs, before) !== signature(newDefs, after)) { problems.push(`${where}: type changed from ${signature(oldDefs, before)} to ${signature(newDefs, after)}`); return; }
  if (before.enum) {
    const missing = before.enum.filter((value) => !(after.enum ?? []).includes(value));
    if (missing.length) problems.push(`${where}: enum value(s) removed: ${missing.join(', ')}`);
    const added = (after.enum ?? []).filter((value) => !before.enum.includes(value));
    if (added.length && side !== 'request') { /* a response enum may grow; clients must ignore unknown values (documented rule) */ }
  }
  if (before.properties) {
    for (const [key, property] of Object.entries(before.properties)) {
      if (!after.properties?.[key]) { problems.push(`${where}.${key}: field removed`); continue; }
      compareNode(`${where}.${key}`, property, after.properties[key], side, oldDefs, newDefs, problems);
    }
    for (const key of Object.keys(after.properties ?? {})) {
      if (!before.properties[key] && side !== 'response' && after.required?.includes(key)) problems.push(`${where}.${key}: new REQUIRED request field`);
    }
    for (const key of before.required ?? []) {
      if (side !== 'request' && !(after.required ?? []).includes(key)) problems.push(`${where}.${key}: required response field became optional`);
    }
    for (const key of after.required ?? []) {
      if (side !== 'response' && !(before.required ?? []).includes(key) && before.properties[key]) problems.push(`${where}.${key}: request field became required`);
    }
  }
  if (before.items && after.items) compareNode(`${where}[]`, before.items, after.items, side, oldDefs, newDefs, problems);
  for (const keyword of ['anyOf', 'oneOf']) {
    if (before[keyword] && after[keyword] && before[keyword].length === after[keyword].length) {
      before[keyword].forEach((branch, index) => compareNode(`${where}<${index}>`, branch, after[keyword][index], side, oldDefs, newDefs, problems));
    }
  }
}

// ---- migrations --------------------------------------------------------------------------------

export const migrationChecksum = (text) => createHash('sha256').update(text.replaceAll('\r\n', '\n')).digest('hex');

/**
 * Expand-only lint for a migration that ships while an older build is supported. A migration may carry the
 * comment `-- contract-approved: <ticket>` after the support window of every build that reads the thing it removes has closed.
 */
/** Tables whose rows the API returns with to_jsonb(row) or SELECT t.* (apps/api/src/modules/domain). */
export const WHOLE_ROW_TABLES = ['tasks', 'classifications', 'task_lists', 'profile_goals', 'profile_responsibilities'];

const REASON = {
  dropColumn: 'DROP COLUMN removes data an older build reads',
  rename: 'a rename is a drop plus an add: add the new name and copy, then remove the old one later',
  retype: 'a column type change can break writes or reads of an older build',
  setNotNull: 'SET NOT NULL breaks inserts from an older build that does not send the column',
  addNotNull: 'ADD COLUMN ... NOT NULL needs a DEFAULT, or an older build cannot insert',
};
const SERIALIZED = Symbol('whole-row table gets a column');

/** Table-constraint words that can follow ADD without the COLUMN keyword (PostgreSQL makes COLUMN optional). */
const TABLE_CONSTRAINT_WORDS = /^(?:CONSTRAINT|PRIMARY|FOREIGN|UNIQUE|CHECK|EXCLUDE|LIKE)\b/i;

/** Splits on commas outside parentheses and quotes: one ALTER TABLE may carry several actions. */
function splitActions(text) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      if (char === quote) quote = null;
    } else if (char === "'" || char === '"') quote = char;
    else if (char === '(') depth += 1;
    else if (char === ')') depth -= 1;
    else if (char === ',' && depth === 0) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map((part) => part.trim()).filter(Boolean);
}

const stripParentheses = (text) => {
  let previous;
  let current = text;
  do {
    previous = current;
    current = current.replace(/\([^()]*\)/g, ' ');
  } while (current !== previous);
  return current;
};

const IDENTIFIER = '(?:"[^"]+"|[A-Za-z_][\\w$]*)';
const ALTER_TABLE = new RegExp(`\\bALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?(${IDENTIFIER}(?:\\s*\\.\\s*${IDENTIFIER})?)\\s*\\*?\\s*([^;]*)`, 'gi');

/** Adds the problems one ALTER TABLE action causes. `table` is the bare, unquoted, lower-case table name. */
function lintAlterAction(action, table, found) {
  const add = /^ADD\s+(?:(COLUMN)\s+)?(?:IF\s+NOT\s+EXISTS\s+)?([\s\S]*)$/i.exec(action);
  if (add && (add[1] || !TABLE_CONSTRAINT_WORDS.test(add[2]))) {
    const definition = stripParentheses(add[2]);
    if (/\bNOT\s+NULL\b/i.test(definition) && !/\bDEFAULT\b/i.test(definition)) found.add(REASON.addNotNull);
    if (WHOLE_ROW_TABLES.includes(table)) found.add(SERIALIZED);
  } else if (/^DROP\s+(?!CONSTRAINT\b)\S/i.test(action)) found.add(REASON.dropColumn);
  else if (/^RENAME\s+(?!CONSTRAINT\b)\S/i.test(action)) found.add(REASON.rename);
  else if (new RegExp(`^ALTER\\s+(?:COLUMN\\s+)?${IDENTIFIER}\\s+(?:SET\\s+DATA\\s+)?TYPE\\b`, 'i').test(action)) found.add(REASON.retype);
  else if (new RegExp(`^ALTER\\s+(?:COLUMN\\s+)?${IDENTIFIER}\\s+SET\\s+NOT\\s+NULL\\b`, 'i').test(action)) found.add(REASON.setNotNull);
}

export function lintMigration(name, sql) {
  const found = new Set();
  const code = sql.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [
    [/\bDROP\s+TABLE\b/i, 'DROP TABLE removes data an older build reads'],
    [/\bDROP\s+COLUMN\b/i, REASON.dropColumn],
    [/\bRENAME\s+(?:COLUMN|TO)\b/i, REASON.rename],
    [/\bALTER\s+COLUMN\s+\S+\s+(?:SET\s+DATA\s+)?TYPE\b/i, REASON.retype],
    [/\bALTER\s+COLUMN\s+\S+\s+SET\s+NOT\s+NULL\b/i, REASON.setNotNull],
    [/\bDROP\s+(?:CONSTRAINT|INDEX|TRIGGER|TYPE)\b/i, 'dropping constraints, indexes, triggers or types changes behaviour an older build relies on'],
    [/\bTRUNCATE\b/i, 'TRUNCATE deletes data'],
  ];
  for (const [pattern, reason] of rules) if (pattern.test(code)) found.add(reason);
  // Per ALTER TABLE statement: COLUMN is optional in PostgreSQL, names may be quoted or schema-qualified, and one
  // statement may carry several comma-separated actions.
  for (const match of code.matchAll(ALTER_TABLE)) {
    const table = match[1].split('.').pop().trim().replaceAll('"', '').toLowerCase();
    for (const action of splitActions(match[2])) lintAlterAction(action, table, found);
  }
  const approved = /--\s*contract-approved:\s*\S+/i.test(sql);
  const projected = /--\s*response-projection:\s*\S+/i.test(sql);
  const problems = [];
  for (const reason of found) {
    if (reason === SERIALIZED) {
      // The API builds some responses with to_jsonb(row) and validates them against a closed schema, so a new column
      // on these tables turns into a 500 on every read (proved by tests/compat-db, test 06).
      if (!projected) problems.push(`${name}: the API serializes this table's whole rows; add the column in a side table, or ship it with the serializer change and mark the migration "-- response-projection: <ticket>"`);
    } else if (!approved) problems.push(`${name}: ${reason}`);
  }
  return problems;
}
