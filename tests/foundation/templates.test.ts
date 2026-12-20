// DC-072: manifest validation, the content lock (version history) and template dates. No database, no network.
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildCatalog, canonical, CatalogError, contentHash, DEFAULT_CATALOG_DIR, dueInstant, isLocalDate, LOCK_FORMAT, loadCatalog, localToday, materialize, readLock, readManifests,
} from '../../apps/api/src/modules/templates/catalog';
import { ManifestError, MAX_TASKS, parseManifest, unsafeText, validateManifest, type Manifest } from '../../apps/api/src/modules/templates/manifest';

const shippedFile = (slug: string, version: number) => readFileSync(path.join(DEFAULT_CATALOG_DIR, slug, `v${version}.json`), 'utf8');
const base = (): Record<string, unknown> => JSON.parse(shippedFile('work-project-kickoff', 1));
const problems = (value: unknown): string[] => {
  try { validateManifest(value); return []; } catch (error) { if (error instanceof ManifestError) return [...error.problems]; throw error; }
};
const withTask = (patch: Record<string, unknown>) => { const m = base(); m.tasks = [{ ...(m.tasks as object[])[0], ...patch }]; return m; };

describe('the shipped catalog', () => {
  it('loads: study, exam and work packs, every published version locked and unchanged', () => {
    const catalog = loadCatalog();
    expect(catalog.packs.map((pack) => [pack.slug, pack.latest.category, pack.versions.map((v) => v.version)])).toEqual([
      ['exam-two-weeks', 'exam', [1, 2]], ['study-week', 'study', [1]], ['work-project-kickoff', 'work', [1]],
    ]);
    expect(catalog.packs.every((pack) => pack.latest.access === 'free')).toBe(true); // screen spec TPL-01: all shipped templates free
    for (const pack of catalog.packs) expect(pack.latest.tasks.length).toBeGreaterThanOrEqual(7); // substantive packs, not stubs
  });
});

describe('malformed manifests are refused as a whole', () => {
  it('refuses broken JSON, oversize files, a wrong format marker and missing fields', () => {
    expect(() => parseManifest('{"format":')).toThrow(ManifestError);
    expect(() => parseManifest(' '.repeat(70_000))).toThrow(/larger than/);
    expect(problems({ ...base(), format: 'planpal-template/2' }).join()).toMatch(/\/format/);
    const missing = base(); delete missing.tasks;
    expect(problems(missing).join()).toMatch(/tasks/);
  });
  it('refuses unknown fields anywhere, so a manifest cannot carry hooks, scripts or URLs', () => {
    expect(problems({ ...base(), script: 'alert(1)' }).join()).toMatch(/\(script\)/);
    expect(problems({ ...base(), onImport: 'fetch("https://x")' }).join()).toMatch(/\(onImport\)/);
    expect(problems(withTask({ url: 'https://example.com' })).join()).toMatch(/\(url\)/);
    expect(problems(withTask({ due: { day: 1, time: '10:00', eval: 'x' } })).join()).toMatch(/\(eval\)/);
  });
  it('refuses embedded code and markup in every text field', () => {
    const attacks = ['<script>alert(1)</script>', '<img src=x onerror=alert(1)>', 'javascript:alert(1)', 'JaVaScRiPt :alert(1)', 'data:text/html,hi',
      '{{constructor.constructor("x")()}}', '${process.env.SECRET}', '{% include x %}', '`rm -rf /`', 'line\u0000break', 'sep arator'];
    for (const attack of attacks) {
      expect(problems(withTask({ title: `Read ${attack} today` })).length, attack).toBeGreaterThan(0);
      expect(problems(withTask({ notes: attack })).length, attack).toBeGreaterThan(0);
      expect(problems({ ...base(), summary: `Plan ${attack} now` }).length, attack).toBeGreaterThan(0);
    }
    expect(unsafeText('Line one\nLine two', true)).toBeNull(); // a line break in notes is text
    expect(unsafeText('Line one\nLine two')).toBe('control character'); // but not in a title
  });
  it('refuses bad values: duplicate keys, too many tasks, impossible times and dates, out-of-range numbers', () => {
    const duplicate = base(); duplicate.tasks = [(duplicate.tasks as object[])[0], (duplicate.tasks as object[])[0]];
    expect(problems(duplicate).join()).toMatch(/duplicate key/);
    const many = base(); many.tasks = Array.from({ length: MAX_TASKS + 1 }, (_, i) => ({ ...(base().tasks as object[])[0], key: `t${i}` }));
    expect(problems(many).length).toBeGreaterThan(0);
    expect(problems(withTask({ due: { day: 1, time: '24:00' } })).length).toBeGreaterThan(0);
    expect(problems(withTask({ due: { day: 91, time: '10:00' } })).length).toBeGreaterThan(0);
    expect(problems(withTask({ duration_minutes: 5 })).length).toBeGreaterThan(0);
    expect(problems({ ...base(), published: '2026-02-30' }).join()).toMatch(/calendar date/);
    expect(problems({ ...base(), access: 'premium' }).length).toBeGreaterThan(0);
    expect(problems({ ...base(), title: ' padded ' }).length).toBeGreaterThan(0);
  });
});

describe('content version history (catalog.lock.json)', () => {
  let dir: string;
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });
  const copy = () => {
    dir = mkdtempSync(path.join(tmpdir(), 'dc072-'));
    for (const [slug, versions] of [['exam-two-weeks', [1, 2]], ['study-week', [1]], ['work-project-kickoff', [1]]] as const) {
      mkdirSync(path.join(dir, slug));
      for (const version of versions) writeFileSync(path.join(dir, slug, `v${version}.json`), shippedFile(slug, version));
    }
    writeFileSync(path.join(dir, 'catalog.lock.json'), readFileSync(path.join(DEFAULT_CATALOG_DIR, 'catalog.lock.json')));
    return dir;
  };
  const refusal = (at: string) => { try { loadCatalog(at); return ''; } catch (error) { if (error instanceof CatalogError) return error.problems.join('\n'); throw error; } };

  it('a copy of the shipped catalog loads; whitespace and line endings are not content changes', () => {
    const at = copy();
    const file = path.join(at, 'study-week', 'v1.json');
    writeFileSync(file, JSON.stringify(JSON.parse(readFileSync(file, 'utf8')), null, '\t').replace(/\n/g, '\r\n'));
    expect(loadCatalog(at).packs).toHaveLength(3);
  });
  it('refuses a changed published version, a deleted one, an unpublished one and a reused id', () => {
    let at = copy();
    const exam = JSON.parse(shippedFile('exam-two-weeks', 1));
    writeFileSync(path.join(at, 'exam-two-weeks', 'v1.json'), JSON.stringify({ ...exam, title: 'Exam in ten days' }));
    expect(refusal(at)).toMatch(/exam-two-weeks@1: published content changed/);
    rmSync(at, { recursive: true }); at = copy();
    rmSync(path.join(at, 'exam-two-weeks', 'v1.json'));
    expect(refusal(at)).toMatch(/exam-two-weeks@1: published version is missing its file/);
    rmSync(at, { recursive: true }); at = copy();
    writeFileSync(path.join(at, 'exam-two-weeks', 'v3.json'), JSON.stringify({ ...exam, version: 3, changes: 'Third.' }));
    expect(refusal(at)).toMatch(/exam-two-weeks@3: not published/);
    rmSync(at, { recursive: true }); at = copy();
    mkdirSync(path.join(at, 'copycat'));
    writeFileSync(path.join(at, 'copycat', 'v1.json'), JSON.stringify({ ...exam, slug: 'copycat' }));
    expect(refusal(at)).toMatch(/exam-two-weeks: id cb178074-\S+ is already used by copycat/);
  });
  it('refuses a file in the wrong place and reports every problem of a bad manifest by path', () => {
    const at = copy();
    writeFileSync(path.join(at, 'study-week', 'v2.json'), shippedFile('study-week', 1)); // says version 1
    writeFileSync(path.join(at, 'study-week', 'latest.json'), '{}');
    mkdirSync(path.join(at, 'evil'));
    writeFileSync(path.join(at, 'evil', 'v1.json'), JSON.stringify({ ...JSON.parse(shippedFile('study-week', 1)), slug: 'evil', title: '<b>x</b>' }));
    const text = refusal(at);
    expect(text).toMatch(/study-week\/v2.json: version 1 does not match its file name/);
    expect(text).toMatch(/study-week\/latest.json: file name must be v<version>.json/);
    expect(text).toMatch(/evil\/v1.json\/title: markup or backtick is not allowed/);
  });
  it('hashes canonical content: key order does not matter, a value does', () => {
    expect(canonical({ b: 1, a: [2, { d: 3, c: 4 }] })).toBe('{"a":[2,{"c":4,"d":3}],"b":1}');
    const manifest = validateManifest(base());
    expect(contentHash(validateManifest(JSON.parse(JSON.stringify(manifest))))).toBe(contentHash(manifest));
    expect(contentHash(validateManifest({ ...base(), summary: 'Different.' }))).not.toBe(contentHash(manifest));
    const { manifests } = readManifests(DEFAULT_CATALOG_DIR);
    expect(() => buildCatalog(manifests, { format: LOCK_FORMAT, versions: {} })).toThrow(CatalogError);
    expect(buildCatalog(manifests, readLock(DEFAULT_CATALOG_DIR)).packs).toHaveLength(3);
  });
});

describe('template dates', () => {
  const exam = (): Manifest => loadCatalog().byId.get('cb178074-9033-4d64-8a25-2b69fb6222a8')!.versions[0]!;
  it('puts each due time on the start date plus its day offset, in the person\'s time zone', () => {
    const tasks = materialize(exam(), '2026-11-02', 'Europe/Istanbul');
    expect(tasks.map((task) => task.due_at)).toEqual([
      '2026-11-02T15:00:00.000Z', '2026-11-03T15:00:00.000Z', '2026-11-05T15:00:00.000Z', '2026-11-07T15:00:00.000Z', '2026-11-09T11:00:00.000Z',
      '2026-11-10T15:00:00.000Z', '2026-11-12T11:00:00.000Z', '2026-11-13T15:00:00.000Z', '2026-11-15T14:00:00.000Z', '2026-11-15T17:00:00.000Z',
    ]);
    expect(materialize(exam(), '2026-12-30', 'UTC')[4]!.due_at).toBe('2027-01-06T14:00:00.000Z'); // crosses a year
  });
  it('keeps the wall time across a daylight saving change, moves a skipped time forward and uses the first of a repeated time', () => {
    expect(dueInstant('2026-03-07', '18:00', 'America/New_York')).toBe('2026-03-07T23:00:00.000Z'); // EST
    expect(dueInstant('2026-03-09', '18:00', 'America/New_York')).toBe('2026-03-09T22:00:00.000Z'); // EDT
    expect(dueInstant('2026-03-08', '02:30', 'America/New_York')).toBe('2026-03-08T07:00:00.000Z'); // 02:30 does not exist: 03:00 EDT
    expect(dueInstant('2026-11-01', '01:30', 'America/New_York')).toBe('2026-11-01T05:30:00.000Z'); // repeated: the first (EDT)
  });
  it('knows real dates and today in a time zone', () => {
    expect(isLocalDate('2028-02-29')).toBe(true);
    expect(isLocalDate('2027-02-29')).toBe(false);
    expect(isLocalDate('2026-1-02')).toBe(false);
    expect(localToday('Pacific/Auckland', new Date('2026-11-02T12:00:00Z'))).toBe('2026-11-03');
    expect(localToday('America/Los_Angeles', new Date('2026-11-02T06:00:00Z'))).toBe('2026-11-01');
  });
});
