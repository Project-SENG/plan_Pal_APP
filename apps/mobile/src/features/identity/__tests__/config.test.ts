import { Platform } from 'react-native';

import appConfig, { STORE_URL_PLACEHOLDER } from '../../../../app.config';
import { authRedirect, LINK_PATHS, readIdentityConfig } from '../config';

const resolve = () => appConfig({ config: {} } as Parameters<typeof appConfig>[0]);
const IDENTITY_ENV = ['PLAN_PAL_SUPABASE_URL', 'PLAN_PAL_SUPABASE_PUBLISHABLE_KEY', 'PLAN_PAL_API_URL', 'PLAN_PAL_LINK_DOMAIN'];

describe(`owner-controlled identity configuration (${Platform.OS})`, () => {
  const saved = { ...process.env };
  beforeEach(() => {
    for (const name of IDENTITY_ENV) delete process.env[name];
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  it('has no identity settings, links or associated domains unless the owner supplies them', () => {
    const config = resolve();
    expect(config.extra).toEqual({ compat: { storeUrlIos: STORE_URL_PLACEHOLDER, storeUrlAndroid: STORE_URL_PLACEHOLDER } });
    expect(config.ios?.associatedDomains).toBeUndefined();
    expect(config.android?.intentFilters).toBeUndefined();
    expect(readIdentityConfig(config.extra)).toBeNull();
  });

  it('copies the owner values into the build and declares verified links on both OSs', () => {
    process.env.PLAN_PAL_SUPABASE_URL = 'https://owner-project.supabase.co';
    process.env.PLAN_PAL_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_owner';
    process.env.PLAN_PAL_API_URL = 'https://api.owner.example';
    process.env.PLAN_PAL_LINK_DOMAIN = 'App.Owner.Example';
    const config = resolve();
    expect(config.ios?.associatedDomains).toEqual(['applinks:app.owner.example']);
    expect(config.android?.intentFilters).toEqual([
      {
        action: 'VIEW',
        autoVerify: true,
        data: LINK_PATHS.map((path) => ({ scheme: 'https', host: 'app.owner.example', path })),
        category: ['BROWSABLE', 'DEFAULT'],
      },
    ]);
    expect(config.plugins).toContainEqual(['expo-secure-store', { configureAndroidBackup: true }]);
    const identity = readIdentityConfig(config.extra);
    expect(identity).toEqual({
      supabaseUrl: 'https://owner-project.supabase.co',
      supabaseKey: 'sb_publishable_owner',
      apiUrl: 'https://api.owner.example',
      linkDomain: 'app.owner.example',
    });
    expect(identity && authRedirect(identity, 'recovery')).toBe('https://app.owner.example/auth/recovery');
    expect(identity && authRedirect(identity, 'confirm')).toBe('https://app.owner.example/sign-in');
  });

  it('rejects a link domain that is a URL, path or wildcard', () => {
    for (const value of ['https://app.example.com', 'app.example.com/auth', '*.example.com', 'localhost']) {
      process.env.PLAN_PAL_LINK_DOMAIN = value;
      expect(resolve).toThrow('PLAN_PAL_LINK_DOMAIN must be a bare host name');
    }
  });

  it('accepts only HTTPS origins, or loopback HTTP for local development', () => {
    const base = { supabaseUrl: 'https://p.supabase.co', supabaseKey: 'k', apiUrl: 'https://api.example.com', linkDomain: null };
    expect(readIdentityConfig({ identity: base })).not.toBeNull();
    expect(readIdentityConfig({ identity: { ...base, apiUrl: 'http://127.0.0.1:3000' } })?.apiUrl).toBe('http://127.0.0.1:3000');
    for (const apiUrl of ['http://api.example.com', 'https://user:pw@api.example.com', 'https://api.example.com/v1', 'https://api.example.com?x=1', 'not a url']) {
      expect(readIdentityConfig({ identity: { ...base, apiUrl } })).toBeNull();
    }
    expect(readIdentityConfig({ identity: { ...base, supabaseKey: ' ' } })).toBeNull();
    expect(readIdentityConfig({ identity: { ...base, supabaseUrl: null } })).toBeNull();
    // Without a link domain, sign-in works but no email link is issued.
    const noLinks = readIdentityConfig({ identity: base });
    expect(noLinks && authRedirect(noLinks, 'recovery')).toBeNull();
  });
});
