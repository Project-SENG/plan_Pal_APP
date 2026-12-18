import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import appConfig, { STORE_URL_PLACEHOLDER } from '../../app.config';

const root = path.resolve(__dirname, '../..');
const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as {
  main: string;
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
};
const lock = JSON.parse(readFileSync(path.join(root, 'package-lock.json'), 'utf8')) as {
  packages: Record<string, { version?: string }>;
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return name === '__tests__' ? [] : sourceFiles(full);
    return /\.(ts|tsx)$/.test(name) ? [full] : [];
  });
}

describe('native foundation manifest', () => {
  const all = { ...manifest.dependencies, ...manifest.devDependencies };

  it('pins every dependency to an exact version that matches the lockfile', () => {
    for (const [name, version] of Object.entries(all)) {
      expect(`${name}@${version}`).toMatch(/@\d+\.\d+\.\d+$/);
      expect(lock.packages[`node_modules/${name}`]?.version).toBe(version);
    }
  });

  it('uses the Expo SDK 58 native stack with Expo Router', () => {
    expect(manifest.main).toBe('expo-router/entry');
    expect(manifest.dependencies.expo).toBe('58.1.4');
    expect(manifest.dependencies['react-native']).toBe('0.88.2');
    expect(manifest.dependencies['expo-router']).toBeDefined();
    expect(manifest.dependencies['expo-dev-client']).toBeDefined();
    expect(manifest.dependencies['react-native-safe-area-context']).toBeDefined();
  });

  it('is not a WebView wrapper and does not import web DOM components', () => {
    expect(all['react-native-webview']).toBeUndefined();
    expect(all['react-native-web']).toBeUndefined();
    const files = [...sourceFiles(path.join(root, 'app')), ...sourceFiles(path.join(root, 'src'))];
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      expect({ file, webview: /WebView|react-native-webview/.test(text) }).toEqual({ file, webview: false });
      expect({ file, dom: /from ['"](react-dom|.*apps\/web)/.test(text) }).toEqual({ file, dom: false });
      expect({ file, domDirective: /['"]use dom['"]/.test(text) }).toEqual({ file, domDirective: false });
    }
  });
});

describe('native app configuration', () => {
  const resolve = () => appConfig({ config: {} } as Parameters<typeof appConfig>[0]);
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it('targets only iOS and Android with a deep-link scheme', () => {
    const config = resolve();
    expect(config.platforms).toEqual(['ios', 'android']);
    expect(config.scheme).toBe('planpal');
    expect(config.plugins).toContain('expo-router');
    expect(config.userInterfaceStyle).toBe('automatic');
    expect(config.android?.softwareKeyboardLayoutMode).toBe('resize');
  });

  it('uses development identifiers unless the owner supplies store identifiers', () => {
    delete process.env.PLAN_PAL_IOS_BUNDLE_ID;
    delete process.env.PLAN_PAL_ANDROID_PACKAGE;
    delete process.env.PLAN_PAL_EAS_PROJECT_ID;
    const dev = resolve();
    expect(dev.ios?.bundleIdentifier).toBe('app.planpal.dev');
    expect(dev.android?.package).toBe('app.planpal.dev');
    // DC-051: the store links default to a marked placeholder until the owner sets them.
    expect(dev.extra).toEqual({ compat: { storeUrlIos: STORE_URL_PLACEHOLDER, storeUrlAndroid: STORE_URL_PLACEHOLDER } });

    process.env.PLAN_PAL_IOS_BUNDLE_ID = 'com.example.owner';
    process.env.PLAN_PAL_ANDROID_PACKAGE = 'com.example.owner';
    process.env.PLAN_PAL_EAS_PROJECT_ID = 'owner-project';
    const owner = resolve();
    expect(owner.ios?.bundleIdentifier).toBe('com.example.owner');
    expect(owner.android?.package).toBe('com.example.owner');
    expect(owner.extra).toEqual({ eas: { projectId: 'owner-project' }, compat: { storeUrlIos: STORE_URL_PLACEHOLDER, storeUrlAndroid: STORE_URL_PLACEHOLDER } });
  });
});
