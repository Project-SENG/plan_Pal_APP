/**
 * DC-042: release profiles and the release identifier guard.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import appConfig, { STORE_URL_PLACEHOLDER } from '../../app.config';

const eas = JSON.parse(readFileSync(path.join(__dirname, '..', '..', 'eas.json'), 'utf8'));
const resolve = () => appConfig({ config: {} } as Parameters<typeof appConfig>[0]);
const OWNER = { PLAN_PAL_IOS_BUNDLE_ID: 'com.example.planpal', PLAN_PAL_ANDROID_PACKAGE: 'com.example.planpal', PLAN_PAL_EAS_PROJECT_ID: 'owner-project' };
const COMMIT = '0123456789abcdef0123456789abcdef01234567';

describe('EAS release profiles', () => {
  it('builds only committed source and keeps build numbers on EAS', () => {
    expect(eas.cli.requireCommit).toBe(true);
    expect(eas.cli.appVersionSource).toBe('remote');
  });

  it('has a store production profile and an internal preview profile, both signed with owner credentials', () => {
    const { preview, production } = eas.build;
    expect(production).toMatchObject({ distribution: 'store', environment: 'production', credentialsSource: 'remote', autoIncrement: true, node: '24.21.0' });
    expect(production.android.buildType).toBe('app-bundle');
    expect(production.env).toEqual({ APP_VARIANT: 'production' });
    expect(preview).toMatchObject({ distribution: 'internal', environment: 'preview', credentialsSource: 'remote', node: '24.21.0' });
    expect(preview.android.buildType).toBe('apk');
    expect(preview.env).toEqual({ APP_VARIANT: 'preview' });
  });

  it('never publishes: no submit profile, no auto-submit, no secrets in env', () => {
    expect(eas.submit).toBeUndefined();
    const text = JSON.stringify(eas);
    expect(text).not.toMatch(/autoSubmit|auto-submit/i);
    for (const profile of Object.values<{ env?: Record<string, string> }>(eas.build))
      for (const key of Object.keys(profile.env ?? {})) expect(key).toBe('APP_VARIANT');
  });
});

describe('release identifier guard', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });
  const set = (env: Record<string, string>) => {
    for (const k of ['APP_VARIANT', 'PLAN_PAL_IOS_BUNDLE_ID', 'PLAN_PAL_ANDROID_PACKAGE', 'PLAN_PAL_EAS_PROJECT_ID', 'EAS_BUILD_GIT_COMMIT_HASH', 'PLAN_PAL_GIT_COMMIT'])
      delete process.env[k];
    Object.assign(process.env, env);
  };

  it.each(['preview', 'production'])('refuses a %s build without the owner identifiers', (variant) => {
    set({ APP_VARIANT: variant });
    expect(resolve).toThrow(/needs the owner's PLAN_PAL_IOS_BUNDLE_ID, PLAN_PAL_ANDROID_PACKAGE, PLAN_PAL_EAS_PROJECT_ID/);
  });

  it('refuses the development identifiers and malformed identifiers in a release build', () => {
    set({ APP_VARIANT: 'production', ...OWNER, PLAN_PAL_IOS_BUNDLE_ID: 'app.planpal.dev' });
    expect(resolve).toThrow(/cannot use the development identifier/);
    set({ APP_VARIANT: 'production', ...OWNER, PLAN_PAL_ANDROID_PACKAGE: 'com.example.plan-pal' });
    expect(resolve).toThrow(/Java package name/);
    set({ APP_VARIANT: 'production', ...OWNER, PLAN_PAL_IOS_BUNDLE_ID: 'planpal' });
    expect(resolve).toThrow(/reverse-DNS bundle ID/);
  });

  it('refuses an unknown variant and a malformed commit', () => {
    set({ APP_VARIANT: 'staging', ...OWNER });
    expect(resolve).toThrow(/development, preview or production/);
    set({ APP_VARIANT: 'production', ...OWNER, EAS_BUILD_GIT_COMMIT_HASH: 'abc123' });
    expect(resolve).toThrow(/40-character git hash/);
  });

  it('embeds the variant and the commit EAS built in a valid release build', () => {
    set({ APP_VARIANT: 'production', ...OWNER, EAS_BUILD_GIT_COMMIT_HASH: COMMIT });
    const config = resolve();
    expect(config.ios?.bundleIdentifier).toBe('com.example.planpal');
    expect(config.android?.package).toBe('com.example.planpal');
    expect(config.extra).toEqual({ eas: { projectId: 'owner-project' }, compat: { storeUrlIos: STORE_URL_PLACEHOLDER, storeUrlAndroid: STORE_URL_PLACEHOLDER }, release: { variant: 'production', commit: COMMIT } });
    expect(config.runtimeVersion).toEqual({ policy: 'fingerprint' });
  });

  it('records no commit when the config is resolved outside EAS', () => {
    set({ APP_VARIANT: 'preview', ...OWNER });
    expect(resolve().extra?.release).toEqual({ variant: 'preview', commit: null });
  });

  it('leaves development builds unchanged', () => {
    set({ APP_VARIANT: 'development' });
    const config = resolve();
    expect(config.ios?.bundleIdentifier).toBe('app.planpal.dev');
    expect(config.extra?.release).toBeUndefined();
  });
});
