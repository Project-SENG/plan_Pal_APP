import { readFileSync } from 'node:fs';
import path from 'node:path';

import { loadAdsSdk, setAdsSdk } from '../sdk';

describe('native ads build configuration', () => {
  const originalEnv = { ...process.env };
  afterEach(() => { process.env = { ...originalEnv }; jest.resetModules(); });
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const load = () => (require('../../../../app.config') as { default: (c: { config: object }) => { extra?: { ads?: Record<string, string> } } }).default({ config: {} });

  it('the SDK is not installed in this build, so the loader returns null and slots collapse', () => {
    setAdsSdk(undefined);
    expect(loadAdsSdk()).toBeNull();
  });
  it('adds nothing to the app config by default', () => {
    delete process.env.PLAN_PAL_ADS_MODE;
    expect(load().extra?.ads).toBeUndefined();
  });
  it('test mode is allowed for development and refused for the production build profile', () => {
    process.env.PLAN_PAL_ADS_MODE = 'test';
    expect(load().extra?.ads).toMatchObject({ mode: 'test', audience: 'unknown' });
    process.env.EAS_BUILD_PROFILE = 'production';
    expect(() => load()).toThrow(/not allowed for the production build profile/);
  });
  it('production mode needs real unit ids and refuses Google test ids', () => {
    process.env.PLAN_PAL_ADS_MODE = 'production';
    expect(() => load()).toThrow(/real/);
    process.env.PLAN_PAL_ADS_ANDROID_BANNER_UNIT = 'ca-app-pub-3940256099942544/6300978111';
    process.env.PLAN_PAL_ADS_IOS_BANNER_UNIT = 'ca-app-pub-3940256099942544/2934735716';
    expect(() => load()).toThrow(/real/);
    process.env.PLAN_PAL_ADS_ANDROID_BANNER_UNIT = 'ca-app-pub-1234567890123456/1234567890';
    process.env.PLAN_PAL_ADS_IOS_BANNER_UNIT = 'ca-app-pub-1234567890123456/0987654321';
    expect(load().extra?.ads).toMatchObject({ mode: 'production' });
  });
  it('rejects an unknown mode', () => {
    process.env.PLAN_PAL_ADS_MODE = 'live';
    expect(() => load()).toThrow(/off, test or production/);
  });
  it('app.json style files carry no real ad unit or app id', () => {
    const text = readFileSync(path.join(__dirname, '../../../../app.config.ts'), 'utf8');
    expect(text).not.toMatch(/ca-app-pub-\d{16}[~/]\d{10}/);
  });
});
