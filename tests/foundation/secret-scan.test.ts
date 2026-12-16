/**
 * DC-029 secret scan (scripts/security/scan-secrets.mjs). Every credential-shaped
 * string below is assembled at run time, so this file itself stays clean.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error plain ES module script without type declarations
import { scanRepository, scanText, serverOnlyValues } from '../../scripts/security/scan-secrets.mjs';

type Finding = { line: number; rule: string; file?: string };
const jwt = (claims: object) => ['eyJhbGciOiJIUzI1NiJ9', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'c2lnbmF0dXJlLXNpZ25hdHVyZQ'].join('.');
const rules = (text: string, options?: object) => (scanText(text, options) as Finding[]).map((finding) => finding.rule);
const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

describe('DC-029 secret scan rules', () => {
  it('finds credentials anywhere', () => {
    expect(rules('-----BEGIN ' + 'RSA PRIVATE KEY-----')).toEqual(['private-key']);
    expect(rules('const k = "' + 'sk' + '-proj-' + 'A1b2'.repeat(8) + '"')).toEqual(['openai-key']);
    expect(rules('sb' + '_secret_' + 'x'.repeat(24))).toEqual(['supabase-secret-key']);
    expect(rules('gh' + 'p_' + 'a'.repeat(36))).toEqual(['github-token']);
    expect(rules('AK' + 'IA' + 'ABCDEFGHIJKLMNOP')).toEqual(['aws-access-key']);
    expect(rules(`key=${jwt({ role: 'service_role', iss: 'supabase' })}`)).toEqual(['elevated-jwt']);
  });
  it('allows the public anon key and ordinary text', () => {
    expect(rules(`VITE_SUPABASE_PUBLISHABLE_KEY=${jwt({ role: 'anon', iss: 'supabase' })}`)).toEqual([]);
    expect(rules('Ask the user to sign in. task-list skeleton')).toEqual([]);
  });
  it('in browser files also refuses server-only variable names, database URLs with passwords and live values', () => {
    expect(rules('fetch(import.meta.env.VITE_OPENAI_API_KEY)', { browser: true })).toEqual(['server-only-variable-name']);
    expect(rules('const u = "postgres' + 'ql://user:' + 'pw@db:5432/x"', { browser: true })).toEqual(['database-url-with-password']);
    const value = 'live-value-' + 'q'.repeat(12);
    const found = scanText(`const x = "${value}";`, { browser: true, secretValues: [value] }) as Finding[];
    expect(found).toEqual([{ line: 1, rule: 'server-only-value' }]);
    expect(JSON.stringify(found)).not.toContain(value); // the finding never repeats the secret
    expect(rules('OPENAI_API_KEY in server code')).toEqual([]); // names are fine outside the browser
  });
  it('collects server-only values from the environment and .env, skipping short placeholders', () => {
    const root = mkdtempSync(join(tmpdir(), 'planpal-scan-')); dirs.push(root);
    writeFileSync(join(root, '.env'), 'OPENAI_API_KEY="from-dotenv-123456"\nPOSTGRES_PASSWORD=short\nVITE_X=public-value-1234\n');
    expect(serverOnlyValues(root, { DATABASE_URL: 'postgresql://a:b@c/d' }).sort()).toEqual(['from-dotenv-123456', 'postgresql://a:b@c/d']);
  });
});

describe('DC-029 repository scan', () => {
  it('reports a leaked value in the built bundle by file, line and rule only', () => {
    const root = mkdtempSync(join(tmpdir(), 'planpal-scan-')); dirs.push(root);
    mkdirSync(join(root, 'apps', 'web', 'dist', 'assets'), { recursive: true });
    const value = 'server-key-' + 'z'.repeat(16);
    writeFileSync(join(root, 'apps', 'web', 'dist', 'assets', 'index.js'), `const a=1;\nconst k="${value}";\n`);
    writeFileSync(join(root, 'apps', 'web', 'dist', 'index.html'), '<script src="/assets/index.js"></script>\n');
    const result = scanRepository(root, { env: { OPENAI_API_KEY: value } });
    expect(result.missingBundle).toBe(false);
    expect(result.findings).toEqual([{ file: 'apps/web/dist/assets/index.js', line: 2, rule: 'server-only-value' }]);
  });
  it('scans tracked files of any extension and skips binary files', () => {
    const root = mkdtempSync(join(tmpdir(), 'planpal-scan-')); dirs.push(root);
    mkdirSync(join(root, 'apps', 'web', 'dist'), { recursive: true });
    writeFileSync(join(root, 'apps', 'web', 'dist', 'index.html'), '<p>ok</p>\n');
    const key = '-----BEGIN ' + 'PRIVATE KEY-----\n';
    for (const name of ['server.pem', 'deploy.key', 'rotate.ps1', 'staging.env', 'notes.cfg']) writeFileSync(join(root, name), `x\n${key}`);
    writeFileSync(join(root, 'image.bin'), Buffer.concat([Buffer.from([0]), Buffer.from(key)]));
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['add', '.'], { cwd: root });
    const found = (scanRepository(root, { env: {} }).findings as Finding[]).map((f) => `${f.file}:${f.rule}`).sort();
    expect(found).toEqual(['deploy.key:private-key', 'notes.cfg:private-key', 'rotate.ps1:private-key', 'server.pem:private-key', 'staging.env:private-key']);
  });
  it('refuses to pass without a built bundle', () => {
    const root = mkdtempSync(join(tmpdir(), 'planpal-scan-')); dirs.push(root);
    expect(scanRepository(root, { env: {} }).missingBundle).toBe(true);
  });
});
