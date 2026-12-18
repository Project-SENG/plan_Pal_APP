import appConfig, { STORE_URL_PLACEHOLDER } from '../../../../app.config';
import { readCompatConfig } from '../config';
import { usableStoreUrl } from '../policy';

describe('DC-051 store links in the build configuration', () => {
  const resolve = () => appConfig({ config: {} } as Parameters<typeof appConfig>[0]);
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it('defaults to a placeholder the update screen refuses to open', () => {
    delete process.env.PLAN_PAL_STORE_URL_IOS;
    delete process.env.PLAN_PAL_STORE_URL_ANDROID;
    const compat = readCompatConfig(resolve().extra);
    expect(compat).toEqual({ storeUrlIos: STORE_URL_PLACEHOLDER, storeUrlAndroid: STORE_URL_PLACEHOLDER });
    expect(usableStoreUrl(compat.storeUrlIos)).toBeNull();
  });

  it('takes the owner store pages from the EAS environment', () => {
    process.env.PLAN_PAL_STORE_URL_IOS = 'https://apps.apple.com/app/id0000000000';
    process.env.PLAN_PAL_STORE_URL_ANDROID = 'https://play.google.com/store/apps/details?id=com.example.planpal';
    const compat = readCompatConfig(resolve().extra);
    expect(usableStoreUrl(compat.storeUrlIos)).toBe('https://apps.apple.com/app/id0000000000');
    expect(usableStoreUrl(compat.storeUrlAndroid)).toBe('https://play.google.com/store/apps/details?id=com.example.planpal');
  });

  it('refuses a store link that is not https, without echoing it', () => {
    process.env.PLAN_PAL_STORE_URL_IOS = 'http://apps.example/secret-looking-value';
    expect(resolve).toThrow('PLAN_PAL_STORE_URL_IOS must be an https store page URL.');
    expect(() => resolve()).not.toThrow(/secret-looking-value/);
  });

  it('reads nothing from a missing or odd extra', () => {
    expect(readCompatConfig(undefined)).toEqual({ storeUrlIos: null, storeUrlAndroid: null });
    expect(readCompatConfig({ compat: { storeUrlIos: 5 } })).toEqual({ storeUrlIos: null, storeUrlAndroid: null });
  });
});
