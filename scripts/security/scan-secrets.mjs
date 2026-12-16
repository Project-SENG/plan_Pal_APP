#!/usr/bin/env node
/**
 * DC-029 secret scan. Run after `npm run build`:
 *
 *   npm run security:scan
 *
 * 1. The built web bundle (apps/web/dist) and the browser sources (apps/web,
 *    packages that the web imports) must hold no credential, no server-only
 *    variable name and no value of a server-only variable set in this
 *    environment or in the repository-root .env.
 * 2. Every git-tracked file must hold no high-confidence credential
 *    (private keys, provider/API keys, elevated Supabase JWTs).
 *
 * Findings name the file, line and rule only. The matched text is never printed.
 * Exit code 1 when anything is found, 2 when the bundle has not been built.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Variables that must never reach a browser. */
export const SERVER_ONLY_VARIABLES = [
  'DATABASE_URL', 'POSTGRES_PASSWORD', 'OPENAI_API_KEY', 'OPENAI_MODEL_ID', 'OPENAI_TRANSCRIPTION_MODEL_ID',
  'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_SECRET_KEY', 'TRANSCRIPTION_ALLOWED_OWNERS', 'COMMANDS_ALLOWED_OWNERS',
];

/** High-confidence credential shapes. Applied to every tracked file and to the bundle. */
const CREDENTIAL_RULES = [
  { rule: 'private-key', pattern: /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/ },
  { rule: 'openai-key', pattern: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/ },
  { rule: 'supabase-secret-key', pattern: /\bsb_secret_[A-Za-z0-9_-]{16,}/ },
  { rule: 'github-token', pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{40,}/ },
  { rule: 'aws-access-key', pattern: /\bAKIA[0-9A-Z]{16}\b/ },
];
/** Only in browser files: things that are fine in server code or docs. */
const BROWSER_RULES = [
  { rule: 'database-url-with-password', pattern: /\bpostgres(?:ql)?:\/\/[^\s:@/'"`]+:[^\s@/'"`]+@/ },
  { rule: 'server-only-variable-name', pattern: new RegExp(`\\b(?:VITE_)?(?:${SERVER_ONLY_VARIABLES.join('|')})\\b`) },
];
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.(eyJ[A-Za-z0-9_-]{8,})\.[A-Za-z0-9_-]{8,}/g;
const MAX_FILE_BYTES = 5 * 1024 * 1024;

/** A JWT is only acceptable in a browser file when it is a public `anon` key. */
function elevatedJwt(line) {
  for (const match of line.matchAll(JWT)) {
    try {
      const claims = JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8'));
      if (claims && typeof claims === 'object' && claims.role !== 'anon') return true;
    } catch { /* not a JWT */ }
  }
  return false;
}

/**
 * Scan one text. Returns findings as { line, rule } only.
 * `secretValues` are exact values that must not appear (never returned).
 */
export function scanText(text, { browser = false, secretValues = [] } = {}) {
  const findings = [];
  const rules = browser ? [...CREDENTIAL_RULES, ...BROWSER_RULES] : CREDENTIAL_RULES;
  const lines = text.split(/\r?\n/);
  lines.forEach((line, index) => {
    for (const { rule, pattern } of rules) if (pattern.test(line)) findings.push({ line: index + 1, rule });
    if (elevatedJwt(line)) findings.push({ line: index + 1, rule: 'elevated-jwt' });
    if (browser) for (const value of secretValues) if (line.includes(value)) findings.push({ line: index + 1, rule: 'server-only-value' });
  });
  return findings;
}

/** Values of server-only variables from the environment and the root .env (8+ characters, so placeholders are skipped). */
export function serverOnlyValues(root, env = process.env) {
  const values = new Set();
  const add = (value) => { const v = String(value ?? '').trim(); if (v.length >= 8) values.add(v); };
  for (const name of SERVER_ONLY_VARIABLES) add(env[name]);
  const file = join(root, '.env');
  if (existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
      if (match && SERVER_ONLY_VARIABLES.includes(match[1])) add(match[2].replace(/^(['"])(.*)\1$/, '$2'));
    }
  }
  return [...values];
}

function* walk(directory) {
  if (!existsSync(directory)) return;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else if (entry.isFile()) yield path;
  }
}

/** Every file is scanned, whatever its extension (.pem, .key, .ps1, .env and so on). Only binary files (a NUL byte) and very large files are skipped. */
function readText(path) {
  if (statSync(path).size > MAX_FILE_BYTES) return null;
  const buffer = readFileSync(path);
  return buffer.includes(0) ? null : buffer.toString('utf8');
}

export function scanRepository(root, { env = process.env, requireBundle = true } = {}) {
  const findings = [];
  const where = (path) => relative(root, path).split(sep).join('/');
  const secretValues = serverOnlyValues(root, env);
  const bundle = join(root, 'apps', 'web', 'dist');
  const bundleFiles = [...walk(bundle)];
  if (requireBundle && bundleFiles.length === 0) return { findings, files: 0, bundleFiles: 0, missingBundle: true };
  const browserFiles = new Set([...bundleFiles, ...walk(join(root, 'apps', 'web', 'src')), join(root, 'apps', 'web', 'index.html'),
    ...walk(join(root, 'packages', 'design-tokens')), ...walk(join(root, 'packages', 'domain', 'src')), ...walk(join(root, 'packages', 'domain', 'planner'))]);
  let files = 0;
  for (const path of browserFiles) {
    const text = existsSync(path) ? readText(path) : null;
    if (text === null) continue;
    files++;
    for (const finding of scanText(text, { browser: true, secretValues })) findings.push({ file: where(path), ...finding });
  }
  let tracked = [];
  try {
    tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', windowsHide: true }).split('\0').filter(Boolean);
  } catch { /* not a git checkout: the bundle scan above still ran */ }
  for (const name of tracked) {
    const path = join(root, name);
    if (browserFiles.has(path) || !existsSync(path)) continue;
    const text = readText(path);
    if (text === null) continue;
    files++;
    for (const finding of scanText(text)) findings.push({ file: name, ...finding });
  }
  return { findings, files, bundleFiles: bundleFiles.length, missingBundle: false };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const result = scanRepository(root);
  if (result.missingBundle) {
    process.stderr.write('Secret scan: apps/web/dist is missing. Run `npm run build` first.\n');
    process.exit(2);
  }
  for (const { file, line, rule } of result.findings) process.stdout.write(`${file}:${line} ${rule}\n`);
  process.stdout.write(`Secret scan: ${result.files} files (${result.bundleFiles} in the web bundle), ${result.findings.length} findings.\n`);
  process.exitCode = result.findings.length ? 1 : 0;
}
