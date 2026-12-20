/**
 * DC-072: the curated template catalog and its content version history.
 *
 * Layout (read once at startup; a bad catalog stops the server, by file name only):
 *   config/templates/<slug>/v<version>.json   one immutable published version of one pack
 *   config/templates/catalog.lock.json        the SHA-256 of every published version
 *
 * The lock is the history. A published version can never change or disappear: its content must still hash to the
 * locked value, and a locked version without its file is refused. A new version is a new file plus a new lock entry
 * (`npm run templates:lock` only appends). Old versions stay importable, so a preview always matches its import.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { localToUtc } from '../domain/time.js';
import { ManifestError, parseManifest, type Manifest } from './manifest.js';

export const LOCK_FORMAT = 'planpal-template-lock/1';
export const DEFAULT_CATALOG_DIR = fileURLToPath(new URL('../../../../../config/templates/', import.meta.url));

export type Lock = { format: typeof LOCK_FORMAT; versions: Record<string, string> };
export type Pack = Readonly<{ id: string; slug: string; latest: Manifest; versions: readonly Manifest[]; hashes: ReadonlyMap<number, string> }>;
export type Catalog = Readonly<{ packs: readonly Pack[]; byId: ReadonlyMap<string, Pack> }>;

export class CatalogError extends Error {
  constructor(readonly problems: readonly string[]) { super(`Invalid template catalog: ${problems.join('; ')}`); this.name = 'CatalogError'; }
}

/** Canonical JSON (sorted keys), so a line-ending or indentation change in the file is not a content change. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
export const contentHash = (manifest: Manifest) => createHash('sha256').update(canonical(manifest)).digest('hex');
export const lockKey = (slug: string, version: number) => `${slug}@${version}`;

/** Reads every manifest file under `dir` (no lock check). Used by the loader and by `templates:lock`. */
export function readManifests(dir: string): { manifests: Manifest[]; problems: string[] } {
  const manifests: Manifest[] = [];
  const problems: string[] = [];
  if (!existsSync(dir)) return { manifests, problems: [`${dir}: catalog folder is missing`] };
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    for (const file of readdirSync(path.join(dir, entry.name)).sort()) {
      const where = `${entry.name}/${file}`;
      const match = /^v(\d{1,3})\.json$/.exec(file);
      if (!match) { problems.push(`${where}: file name must be v<version>.json`); continue; }
      try {
        const manifest = parseManifest(readFileSync(path.join(dir, entry.name, file), 'utf8'));
        if (manifest.slug !== entry.name) problems.push(`${where}: slug ${manifest.slug} does not match its folder`);
        else if (manifest.version !== Number(match[1])) problems.push(`${where}: version ${manifest.version} does not match its file name`);
        else manifests.push(manifest);
      } catch (error) {
        if (error instanceof ManifestError) problems.push(...error.problems.map((problem) => `${where}${problem}`));
        else throw error;
      }
    }
  }
  return { manifests, problems };
}

export function readLock(dir: string): Lock {
  const file = path.join(dir, 'catalog.lock.json');
  if (!existsSync(file)) return { format: LOCK_FORMAT, versions: {} };
  const lock = JSON.parse(readFileSync(file, 'utf8')) as Lock;
  if (lock?.format !== LOCK_FORMAT || typeof lock.versions !== 'object' || lock.versions === null) throw new CatalogError(['catalog.lock.json: unknown format']);
  return lock;
}

/** Builds a catalog from validated manifests and the lock. Every problem is collected before refusing. */
export function buildCatalog(manifests: readonly Manifest[], lock: Lock, problems: string[] = []): Catalog {
  const groups = new Map<string, Manifest[]>();
  for (const manifest of manifests) groups.set(manifest.slug, [...(groups.get(manifest.slug) ?? []), manifest]);
  const packs: Pack[] = [];
  const ids = new Map<string, string>();
  const seen = new Set<string>();
  for (const [slug, list] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    const versions = [...list].sort((a, b) => a.version - b.version);
    const id = versions[0]!.id;
    if (versions.some((manifest) => manifest.id !== id)) problems.push(`${slug}: every version must keep the same id`);
    if (ids.has(id)) problems.push(`${slug}: id ${id} is already used by ${ids.get(id)}`);
    ids.set(id, slug);
    const hashes = new Map<number, string>();
    for (const manifest of versions) {
      const key = lockKey(slug, manifest.version);
      seen.add(key);
      const hash = contentHash(manifest);
      const locked = lock.versions[key];
      if (!locked) problems.push(`${key}: not published in catalog.lock.json (run npm run templates:lock)`);
      else if (locked !== hash) problems.push(`${key}: published content changed; publish a new version instead`);
      hashes.set(manifest.version, hash);
    }
    packs.push({ id, slug, latest: versions.at(-1)!, versions, hashes });
  }
  for (const key of Object.keys(lock.versions)) if (!seen.has(key)) problems.push(`${key}: published version is missing its file`);
  if (problems.length) throw new CatalogError(problems);
  return { packs, byId: new Map(packs.map((pack) => [pack.id, pack])) };
}

export function loadCatalog(dir: string = DEFAULT_CATALOG_DIR): Catalog {
  const { manifests, problems } = readManifests(dir);
  return buildCatalog(manifests, readLock(dir), problems);
}

// ---- dates -------------------------------------------------------------------------------------------------------

const LOCAL_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** True for a real calendar date written YYYY-MM-DD. */
export function isLocalDate(value: string): boolean {
  const match = LOCAL_DATE.exec(value);
  if (!match) return false;
  const time = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return new Date(time).toISOString().slice(0, 10) === value;
}

export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** The local calendar date of an instant in a time zone. */
export function localToday(timezone: string, now: Date = new Date()): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(now).map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/**
 * The UTC instant of a local date and time. A repeated time (clocks back) uses its first occurrence. A skipped time
 * (clocks forward) moves to the first existing quarter hour after it, so a template due time is never dropped.
 */
export function dueInstant(date: string, time: string, timezone: string): string {
  let local = Date.parse(`${date}T${time}:00Z`);
  for (let step = 0; step <= 12; step++, local += 15 * 60_000) {
    try { return localToUtc(new Date(local).toISOString().slice(0, 16), timezone, 'earlier'); }
    catch (error) { if (!(error instanceof RangeError) || !/Nonexistent/.test(error.message)) throw error; }
  }
  throw new RangeError('No valid local time near the template due time.');
}

export type PlannedTask = Readonly<{ key: string; title: string; notes: string; duration_minutes: number | null; due_at: string | null }>;

/** Exactly the tasks an import of this manifest creates for this start date and time zone. Pure; used by preview and import. */
export function materialize(manifest: Manifest, startDate: string, timezone: string): PlannedTask[] {
  return manifest.tasks.map((task) => ({
    key: task.key, title: task.title, notes: task.notes, duration_minutes: task.duration_minutes,
    due_at: task.due ? dueInstant(addDays(startDate, task.due.day), task.due.time, timezone) : null,
  }));
}
