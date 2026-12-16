import { isIP } from 'node:net';

export type ApiConfig = Readonly<{
  environment: 'development' | 'test' | 'production';
  host: string;
  port: number;
  databaseUrl: string;
}>;

export class ConfigurationError extends Error {
  constructor(fields: string[]) {
    // Report names only. Never interpolate supplied environment values or credentials.
    super(`Invalid environment configuration: ${fields.join(', ')}.`);
    this.name = 'ConfigurationError';
  }
}

export function readApiConfig(env: Readonly<Record<string, string | undefined>>): ApiConfig {
  const errors: string[] = [];
  const environment = env.NODE_ENV;
  const host = env.API_HOST;
  const portText = env.API_PORT;
  const databaseUrl = env.DATABASE_URL;
  if (!['development', 'test', 'production'].includes(environment ?? '')) errors.push('NODE_ENV');
  if (!host || (isIP(host) === 0 && !/^[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(host))) errors.push('API_HOST');
  if (!portText || !/^\d+$/.test(portText) || Number(portText) < 1 || Number(portText) > 65535) errors.push('API_PORT');
  try {
    const parsed = new URL(databaseUrl ?? '');
    if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !parsed.hostname || parsed.pathname === '/') {
      errors.push('DATABASE_URL');
    }
  } catch {
    errors.push('DATABASE_URL');
  }
  if (errors.length) throw new ConfigurationError(errors);
  return Object.freeze({
    environment: environment as ApiConfig['environment'],
    host: host as string,
    port: Number(portText),
    databaseUrl: databaseUrl as string,
  });
}

/**
 * Addresses of the reverse proxies in front of the API, as IPs, CIDR ranges,
 * `loopback` or `uniquelocal` (private networks). Rate limits use the client
 * address, which is only correct when the proxy is listed. Unset trusts nothing,
 * so a directly reachable API ignores X-Forwarded-For. Hop counts are not
 * accepted: they cannot check who is connecting.
 */
export function readTrustedProxies(env: Readonly<Record<string, string | undefined>>): string[] {
  const entries = (env.TRUSTED_PROXIES ?? '').split(',').map(entry => entry.trim()).filter(Boolean);
  const valid = (entry: string) => {
    if (entry === 'loopback' || entry === 'uniquelocal') return true;
    const [address = '', bits, extra] = entry.split('/');
    const family = isIP(address);
    if (!family || extra !== undefined) return false;
    // A /0 range would trust everyone.
    return bits === undefined || (/^\d{1,3}$/.test(bits) && Number(bits) >= 1 && Number(bits) <= (family === 4 ? 32 : 128));
  };
  if (!entries.every(valid)) throw new ConfigurationError(['TRUSTED_PROXIES']);
  return entries;
}
