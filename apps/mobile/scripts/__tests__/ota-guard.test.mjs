// DC-051 OTA boundary tests: node --test scripts/__tests__/ (from apps/mobile)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyChange, compareRuntimeVersions, runtimePolicyProblems } from '../ota-guard.mjs';

const mobile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('a change to screens, components or API client code may go over the air', () => {
  const verdict = classifyChange(['apps/mobile/app/(tabs)/tasks.tsx', 'apps/mobile/src/components/ui.tsx', 'apps/mobile/src/features/api/client.ts', 'apps/mobile/src/features/compat/policy.ts']);
  assert.equal(verdict.ota, true);
  assert.equal(verdict.jsOnly.length, 4);
});

test('dependency, configuration and native changes need a store build', () => {
  for (const file of ['apps/mobile/package.json', 'apps/mobile/package-lock.json', 'apps/mobile/app.config.ts', 'apps/mobile/eas.json', 'apps/mobile/metro.config.js', 'apps/mobile/android/app/build.gradle', 'apps/mobile/ios/Plan/Info.plist', 'apps/mobile/plugins/with-thing.js', 'apps/mobile/src/native/Module.kt']) {
    const verdict = classifyChange([file]);
    assert.equal(verdict.ota, false, file);
    assert.deepEqual(verdict.native, [file]);
  }
});

test('policy-relevant JavaScript needs review even though it is JavaScript', () => {
  for (const file of ['apps/mobile/src/features/consent/disclosure.ts', 'apps/mobile/src/features/identity/session.ts', 'apps/mobile/src/features/voice/controller.ts', 'apps/mobile/app/settings.tsx', 'apps/mobile/app/auth/recovery.tsx']) {
    const verdict = classifyChange([file]);
    assert.equal(verdict.ota, false, file);
    assert.deepEqual(verdict.policy, [file]);
  }
});

test('an unknown file under apps/mobile fails closed; files outside the app are ignored', () => {
  assert.equal(classifyChange(['apps/mobile/something-new.json']).ota, false);
  const outside = classifyChange(['apps/api/src/app.ts', 'docs/runbooks/staging.md', 'db/migrations/009_x.sql']);
  assert.equal(outside.ota, true);
  assert.equal(outside.ignored.length, 3);
});

test('mixed changes report every reason', () => {
  const verdict = classifyChange(['apps/mobile/src/components/ui.tsx', 'apps/mobile/package.json', 'apps/mobile/src/features/consent/disclosure.ts']);
  assert.equal(verdict.ota, false);
  assert.equal(verdict.reasons.length, 2);
});

test('windows separators are understood', () => {
  assert.equal(classifyChange(['apps\\mobile\\package.json']).ota, false);
});

test('the update must target the same runtime version as the build in the field', () => {
  const manifest = (ios, android) => ({ platforms: { ios: { runtimeVersion: ios }, android: { runtimeVersion: android } } });
  assert.deepEqual(compareRuntimeVersions(manifest('a1', 'b1'), manifest('a1', 'b1')), []);
  assert.match(compareRuntimeVersions(manifest('a1', 'b1'), manifest('a2', 'b1'))[0], /ios: runtime version changed from a1 to a2/);
  assert.match(compareRuntimeVersions(manifest('a1', null), manifest('a1', 'b1'))[0], /android: a manifest has no runtimeVersion/);
});

test('the repository keeps the fingerprint runtime policy', () => {
  assert.deepEqual(runtimePolicyProblems(readFileSync(path.join(mobile, 'app.config.ts'), 'utf8')), []);
  assert.equal(runtimePolicyProblems("runtimeVersion: '1.0.0'").length, 1);
});
