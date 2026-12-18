import { compatHeaders, clientHeaderValue, readClientInfo } from '../clientInfo';
import { fetchPolicy, parsePolicy, upgradeDetail, usableStoreUrl } from '../policy';
import { compareVersions, isVersion } from '../version';

const answer = (overrides: Record<string, unknown> = {}) => ({
  contract: { current: 1, minimum: 1 },
  platforms: {
    ios: { minimum_version: '0.2.0', latest_version: '0.3.0', update_url: 'https://apps.example/plan-pal' },
    android: { minimum_version: '0.1.0', latest_version: '0.1.0', update_url: null },
  },
  flags: { voice_capture: true, command_assistant: false },
  client: { status: 'unknown' },
  ...overrides,
});
const respond = (body: unknown, ok = true) => jest.fn(async () => ({ ok, status: ok ? 200 : 500, json: async () => body }) as unknown as Response);

describe('DC-051 versions and headers', () => {
  it('compares numerically', () => {
    expect(compareVersions('0.10.0', '0.9.0')).toBeGreaterThan(0);
    expect(compareVersions('1.2.3', '1.2.3')).toBe(0);
    expect(compareVersions('0.1.0', '0.1.1')).toBeLessThan(0);
    expect(isVersion('1.0')).toBe(false);
    expect(isVersion('1.0.0-beta')).toBe(false);
  });

  it('builds the client header from version strings only', () => {
    const info = readClientInfo('ios', '0.1.0', '12');
    expect(info).toEqual({ platform: 'ios', version: '0.1.0', build: '12' });
    expect(clientHeaderValue(info!)).toBe('ios/0.1.0/12');
    expect(compatHeaders(info)).toEqual({ 'X-Plan-Pal-Client': 'ios/0.1.0/12', 'X-Plan-Pal-Api-Contract': '1' });
    expect(readClientInfo('android', '0.1.0', null)).toEqual({ platform: 'android', version: '0.1.0', build: null });
  });

  it('sends nothing when the build cannot identify itself', () => {
    expect(readClientInfo('web', '0.1.0', '1')).toBeNull();
    expect(readClientInfo('ios', 'dev', '1')).toBeNull();
    expect(compatHeaders(null)).toEqual({});
  });
});

describe('DC-051 policy answer', () => {
  it('parses the documented shape and ignores flags and fields it does not know', () => {
    const policy = parsePolicy(answer({ flags: { voice_capture: true, from_the_future: true, odd: 'yes' }, extra: 1 }));
    expect(policy?.flags).toEqual({ voice_capture: true, from_the_future: true });
    expect(policy?.platforms.ios).toEqual({ minimumVersion: '0.2.0', latestVersion: '0.3.0', updateUrl: 'https://apps.example/plan-pal' });
    expect(policy?.serverVerdict).toBe('unknown');
  });

  it('rejects an answer without the documented shape', () => {
    for (const bad of [null, [], {}, answer({ contract: null }), answer({ platforms: { ios: {}, android: {} } }), answer({ contract: { current: '1', minimum: 1 } })]) {
      expect(parsePolicy(bad)).toBeNull();
    }
  });

  it('treats only a real https store page as a link', () => {
    expect(usableStoreUrl('https://apps.example/plan-pal')).toBe('https://apps.example/plan-pal');
    expect(usableStoreUrl('https://store-link-not-set.invalid/plan-pal')).toBeNull();
    expect(usableStoreUrl('http://apps.example/plan-pal')).toBeNull();
    expect(usableStoreUrl('javascript:alert(1)')).toBeNull();
    expect(usableStoreUrl('https://user:pw@apps.example/x')).toBeNull();
    expect(usableStoreUrl(undefined)).toBeNull();
  });

  it('asks for an update below the minimum, and when the server says the build is blocked', () => {
    const policy = parsePolicy(answer())!;
    const old = readClientInfo('ios', '0.1.0', '1');
    expect(upgradeDetail(policy, old, null)).toEqual({ minimumVersion: '0.2.0', updateUrl: 'https://apps.example/plan-pal', reason: 'below_minimum' });
    expect(upgradeDetail(policy, readClientInfo('ios', '0.2.0', '2'), null)).toBeNull();
    expect(upgradeDetail(policy, readClientInfo('android', '0.1.0', '1'), null)).toBeNull();
    const blocked = parsePolicy(answer({ client: { status: 'update_required' } }))!;
    expect(upgradeDetail(blocked, readClientInfo('android', '0.1.0', '1'), 'https://play.example/plan-pal')).toEqual({ minimumVersion: '0.1.0', updateUrl: 'https://play.example/plan-pal', reason: 'blocked_build' });
    expect(upgradeDetail(policy, null, null)).toBeNull();
  });
});

describe('DC-051 launch read', () => {
  it('sends the build headers to the public policy path and returns the parsed answer', async () => {
    const fetchImpl = respond(answer());
    const policy = await fetchPolicy('https://api.example', readClientInfo('ios', '0.1.0', '7'), fetchImpl);
    expect(policy?.contract).toEqual({ current: 1, minimum: 1 });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.example/api/v1/client-policy');
    expect(init.headers).toMatchObject({ 'X-Plan-Pal-Client': 'ios/0.1.0/7', 'X-Plan-Pal-Api-Contract': '1' });
    expect(JSON.stringify(init.headers)).not.toMatch(/authorization/i);
  });

  it('fails open: offline, an error status or an odd answer never block the app', async () => {
    expect(await fetchPolicy('https://api.example', null, jest.fn(async () => { throw new TypeError('offline'); }))).toBeNull();
    expect(await fetchPolicy('https://api.example', null, respond({}, false))).toBeNull();
    expect(await fetchPolicy('https://api.example', null, respond({ nope: true }))).toBeNull();
  });
});
