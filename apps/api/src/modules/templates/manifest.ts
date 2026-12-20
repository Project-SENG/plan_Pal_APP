/**
 * DC-072: declarative template manifests.
 *
 * A template pack is data, never code. One file holds one published version of one pack:
 *   config/templates/<slug>/v<version>.json
 * The format is closed: every object refuses unknown fields, so a manifest cannot carry a script, a hook, an
 * expression or a URL field. Every text field must also pass `safeText`, which refuses markup, template
 * placeholders, script URLs and control characters. A manifest that fails any rule is refused as a whole,
 * with the paths of every problem; nothing is half-loaded.
 */
import { Ajv2020 } from 'ajv/dist/2020.js';

export const MANIFEST_FORMAT = 'planpal-template/1';
export const MAX_TASKS = 30;
export const MAX_DAY_OFFSET = 90;
export const MAX_MANIFEST_BYTES = 64 * 1024;
export const CATEGORIES = ['study', 'exam', 'work'] as const;
export type Category = (typeof CATEGORIES)[number];
export type Access = 'free' | 'paid';

export type TemplateTask = Readonly<{
  key: string;
  title: string;
  notes: string;
  duration_minutes: number | null;
  /** Due on `day` days after the chosen start date, at local `time`, in the person's time zone. Null: no due date. */
  due: Readonly<{ day: number; time: string }> | null;
}>;

export type Manifest = Readonly<{
  format: typeof MANIFEST_FORMAT;
  id: string;
  slug: string;
  version: number;
  published: string;
  changes: string;
  category: Category;
  access: Access;
  title: string;
  summary: string;
  list_name: string;
  tasks: readonly TemplateTask[];
}>;

export class ManifestError extends Error {
  constructor(readonly problems: readonly string[]) { super(`Invalid template manifest: ${problems.join('; ')}`); this.name = 'ManifestError'; }
}

const text = (maxLength: number, minLength = 1) => ({ type: 'string', minLength, maxLength });
const trimmed = (maxLength: number) => ({ ...text(maxLength), pattern: '^\\S(?:[\\s\\S]*\\S)?$' });

const schema = {
  type: 'object',
  additionalProperties: false,
  required: ['format', 'id', 'slug', 'version', 'published', 'changes', 'category', 'access', 'title', 'summary', 'list_name', 'tasks'],
  properties: {
    format: { const: MANIFEST_FORMAT },
    id: { type: 'string', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' },
    slug: { type: 'string', pattern: '^[a-z0-9]+(?:-[a-z0-9]+)*$', maxLength: 40 },
    version: { type: 'integer', minimum: 1, maximum: 999 },
    published: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
    changes: trimmed(300),
    category: { enum: CATEGORIES },
    access: { enum: ['free', 'paid'] },
    title: trimmed(80),
    summary: trimmed(300),
    list_name: trimmed(60),
    tasks: {
      type: 'array', minItems: 1, maxItems: MAX_TASKS,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['key', 'title', 'notes', 'duration_minutes', 'due'],
        properties: {
          key: { type: 'string', pattern: '^[a-z0-9]+(?:-[a-z0-9]+)*$', maxLength: 40 },
          title: trimmed(120),
          notes: text(500, 0),
          duration_minutes: { anyOf: [{ type: 'integer', minimum: 15, maximum: 480 }, { type: 'null' }] },
          due: {
            anyOf: [{ type: 'null' }, {
              type: 'object', additionalProperties: false, required: ['day', 'time'],
              properties: {
                day: { type: 'integer', minimum: 0, maximum: MAX_DAY_OFFSET },
                time: { type: 'string', pattern: '^(?:[01]\\d|2[0-3]):[0-5]\\d$' },
              },
            }],
          },
        },
      },
    },
  },
} as const;

const ajv = new Ajv2020({ allErrors: true, strict: true });
const structure = ajv.compile(schema);

/**
 * Text that a person reads, nothing that something executes or expands. Refused:
 *   markup (`<`, `>`), backticks, placeholders (`{{`, `${`, `{%`), script-like URLs (javascript:, data:, vbscript:, file:),
 *   and control characters other than a line break in notes.
 */
export function unsafeText(value: string, allowLineBreaks = false): string | null {
  if (/[<>`]/.test(value)) return 'markup or backtick';
  if (/\{\{|\$\{|\{%/.test(value)) return 'template placeholder';
  if (/\b(?:javascript|data|vbscript|file)\s*:/i.test(value)) return 'script or data URL';
  for (const char of value) {
    const code = char.codePointAt(0)!;
    const control = code < 0x20 || code === 0x7f || code === 0x2028 || code === 0x2029;
    if (control && !(allowLineBreaks && code === 0x0a)) return 'control character';
  }
  return null;
}

/** Validates one parsed manifest. Throws ManifestError listing every problem. */
export function validateManifest(raw: unknown): Manifest {
  const problems: string[] = [];
  if (!structure(raw)) {
    for (const error of structure.errors ?? []) {
      const where = error.instancePath || '/';
      const extra = error.keyword === 'additionalProperties' ? ` (${String((error.params as { additionalProperty?: string }).additionalProperty)})` : '';
      problems.push(`${where}: ${error.message ?? 'invalid'}${extra}`);
    }
    throw new ManifestError(problems);
  }
  const manifest = raw as unknown as Manifest;
  const check = (path: string, value: string, lineBreaks = false) => {
    const reason = unsafeText(value, lineBreaks);
    if (reason) problems.push(`${path}: ${reason} is not allowed`);
  };
  for (const field of ['changes', 'title', 'summary', 'list_name'] as const) check(`/${field}`, manifest[field]);
  const keys = new Set<string>();
  manifest.tasks.forEach((task, index) => {
    check(`/tasks/${index}/title`, task.title);
    check(`/tasks/${index}/notes`, task.notes, true);
    if (keys.has(task.key)) problems.push(`/tasks/${index}/key: duplicate key ${task.key}`);
    keys.add(task.key);
  });
  const published = Date.parse(`${manifest.published}T00:00:00Z`);
  if (!Number.isFinite(published) || new Date(published).toISOString().slice(0, 10) !== manifest.published) problems.push('/published: not a calendar date');
  if (problems.length) throw new ManifestError(problems);
  return manifest;
}

/** Parses manifest file text. Size and JSON errors are manifest errors too. */
export function parseManifest(source: string): Manifest {
  if (Buffer.byteLength(source, 'utf8') > MAX_MANIFEST_BYTES) throw new ManifestError([`/: larger than ${MAX_MANIFEST_BYTES} bytes`]);
  let raw: unknown;
  try { raw = JSON.parse(source); } catch { throw new ManifestError(['/: not valid JSON']); }
  return validateManifest(raw);
}
