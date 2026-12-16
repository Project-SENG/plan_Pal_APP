import { describe, expect, it } from 'vitest';
import { createApp } from '../../apps/api/src/app.js';
import { readTrustedProxies } from '../../apps/api/src/config.js';

/** Seven visitors behind one proxy. The limiter runs before the (unconfigured) handler. */
async function statuses(trustedProxies: string[], remoteAddress = '172.18.0.2') {
  const app = createApp({ trustedProxies });
  const codes: number[] = [];
  for (let visitor = 0; visitor < 7; visitor++) {
    const response = await app.inject({ method: 'POST', url: '/api/v1/account/deletion-requests', remoteAddress,
      headers: { 'x-forwarded-for': `203.0.113.${visitor}` }, payload: { email: `v${visitor}@example.invalid` } });
    codes.push(response.statusCode);
  }
  await app.close();
  return codes;
}

describe('DC-040 rate limits behind a reverse proxy', () => {
  it('limits each visitor separately when the proxy is trusted', async () => {
    expect(await statuses(['uniquelocal'])).not.toContain(429);
    expect(await statuses(['172.18.0.0/16'])).not.toContain(429);
  });

  it('ignores X-Forwarded-For when no proxy is configured or the caller is not the proxy', async () => {
    expect((await statuses([])).slice(5)).toEqual([429, 429]);
    expect((await statuses(['uniquelocal'], '198.51.100.9')).slice(5)).toEqual([429, 429]);
  });

  it('accepts only addresses and named private ranges', () => {
    expect(readTrustedProxies({})).toEqual([]);
    expect(readTrustedProxies({ TRUSTED_PROXIES: 'loopback, 10.0.0.0/8' })).toEqual(['loopback', '10.0.0.0/8']);
    for (const bad of ['true', '1', '0.0.0.0/0', '10.0.0.0/99', 'proxy']) expect(() => readTrustedProxies({ TRUSTED_PROXIES: bad })).toThrow('TRUSTED_PROXIES');
  });
});
