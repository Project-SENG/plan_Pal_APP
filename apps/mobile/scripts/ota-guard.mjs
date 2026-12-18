#!/usr/bin/env node
// DC-051: refuses an over-the-air update that should be a store build.
//
// Rules (docs/architecture/client-compatibility.md section 5):
//  - an OTA update may change JavaScript and bundled assets under apps/mobile/app and apps/mobile/src only;
//  - anything else under apps/mobile (dependencies, app.config.ts, eas.json, native folders, plugins) changes the
//    native runtime or the store declarations and needs a new store build and review;
//  - some JavaScript is policy-relevant (consent text, sign-in and account deletion, microphone use): it also needs
//    a store build and review, so an OTA update never replaces the review of what users agreed to;
//  - the runtime version of the build the update targets must equal the runtime version of the update.
// expo-updates is not installed in this repository yet, so no OTA channel exists; this guard fails closed
// so the rule is already enforced when the owner adds one.
//
// Usage (from the repository root):
//   node apps/mobile/scripts/ota-guard.mjs --base <git ref> [--head <git ref>] [--runtime-before <manifest.json> --runtime-after <manifest.json>]
// Exit code 0: the change may go over the air. Exit code 1: it needs a store build (reasons printed).
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..', '..');

/** JavaScript the store reviewed as part of the app's declarations. Edit this list in the same change that adds such a feature. */
export const POLICY_PATHS = [
  /^apps\/mobile\/src\/features\/consent\//,
  /^apps\/mobile\/src\/features\/identity\//,
  /^apps\/mobile\/src\/features\/voice\//,
  /^apps\/mobile\/app\/(settings|voice|sign-in)\.tsx$/,
  /^apps\/mobile\/app\/auth\//,
];
const JS_ONLY = [/^apps\/mobile\/app\//, /^apps\/mobile\/src\//];
const NATIVE_ASSET = /\.(?:java|kt|swift|m|mm|h|gradle|plist|pbxproj|xcprivacy|entitlements|p12|keystore)$/i;

/** Splits a list of changed files into what an OTA update may carry and what it may not. */
export function classifyChange(files) {
  const result = { ota: true, native: [], policy: [], jsOnly: [], ignored: [], reasons: [] };
  for (const file of files.map((name) => name.replaceAll('\\', '/'))) {
    if (!file.startsWith('apps/mobile/')) { result.ignored.push(file); continue; }
    if (NATIVE_ASSET.test(file) || !JS_ONLY.some((pattern) => pattern.test(file))) { result.native.push(file); continue; }
    if (POLICY_PATHS.some((pattern) => pattern.test(file))) { result.policy.push(file); continue; }
    result.jsOnly.push(file);
  }
  if (result.native.length) result.reasons.push(`native or build configuration changed (needs a store build): ${result.native.join(', ')}`);
  if (result.policy.length) result.reasons.push(`policy-relevant code changed (needs store review): ${result.policy.join(', ')}`);
  result.ota = result.reasons.length === 0;
  return result;
}

/** The runtime versions in two DC-042 release manifests must match platform by platform. */
export function compareRuntimeVersions(before, after) {
  const problems = [];
  for (const platform of ['ios', 'android']) {
    const a = before?.platforms?.[platform]?.runtimeVersion ?? null;
    const b = after?.platforms?.[platform]?.runtimeVersion ?? null;
    if (!a || !b) problems.push(`${platform}: a manifest has no runtimeVersion (cannot prove the runtime is unchanged)`);
    else if (a !== b) problems.push(`${platform}: runtime version changed from ${a} to ${b} (needs a store build)`);
  }
  return problems;
}

/** app.config.ts must keep the fingerprint policy: the runtime version then changes whenever native code or config does. */
export function runtimePolicyProblems(configText) {
  return /runtimeVersion:\s*\{\s*policy:\s*['"]fingerprint['"]\s*\}/.test(configText)
    ? []
    : ['app.config.ts must set runtimeVersion: { policy: \'fingerprint\' } before any OTA channel exists'];
}

const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();

function parse(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]?.replace(/^--/, '');
    if (!['base', 'head', 'runtime-before', 'runtime-after'].includes(key) || argv[i + 1] === undefined) throw new Error(`unknown or incomplete option ${argv[i]}`);
    args[key] = argv[i + 1];
  }
  if (!args.base) throw new Error('--base <git ref> is required');
  return args;
}

function main() {
  const args = parse(process.argv.slice(2));
  const files = git('diff', '--name-only', `${args.base}...${args.head ?? 'HEAD'}`).split('\n').filter(Boolean);
  const verdict = classifyChange(files);
  const problems = [...verdict.reasons, ...runtimePolicyProblems(readFileSync(path.join(repo, 'apps/mobile/app.config.ts'), 'utf8'))];
  if (args['runtime-before'] || args['runtime-after']) {
    if (!args['runtime-before'] || !args['runtime-after'] || ![args['runtime-before'], args['runtime-after']].every(existsSync)) problems.push('both --runtime-before and --runtime-after must be existing manifest files');
    else problems.push(...compareRuntimeVersions(JSON.parse(readFileSync(args['runtime-before'], 'utf8')), JSON.parse(readFileSync(args['runtime-after'], 'utf8'))));
  }
  console.log(`Changed files: ${files.length}; JavaScript only: ${verdict.jsOnly.length}; native or build: ${verdict.native.length}; policy-relevant: ${verdict.policy.length}; outside the app: ${verdict.ignored.length}.`);
  if (problems.length) {
    console.error('This change may NOT go over the air:');
    for (const problem of problems) console.error(`- ${problem}`);
    process.exit(1);
  }
  console.log('This change is JavaScript-only and not policy-relevant: it may go over the air (same runtime version).');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
