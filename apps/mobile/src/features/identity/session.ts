import type { Session } from '@supabase/supabase-js';

/** A failed API call. `message` stays generic; `code` and `detail` carry the server's ErrorEnvelope. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null,
    readonly detail: string | null,
  ) {
    super(message);
  }
}

export class SessionExpiredError extends Error {
  constructor() {
    super('Your session has expired. Please sign in again.');
  }
}

/** DC-051: hooks into the app-wide version check. Tests leave it out. */
export type CompatHooks = Readonly<{
  /** Headers that tell the API which build is calling (version strings only). */
  headers(): Record<string, string>;
  /** The API answered 426 UPGRADE_REQUIRED: this build is no longer supported. */
  upgradeRequired(detail: { minimumVersion: string | null; updateUrl: string | null; reason: string | null }): void;
}>;

async function errorBody(response: Response): Promise<{ code: string | null; detail: string | null; upgrade: { minimumVersion: string | null; updateUrl: string | null; reason: string | null } }> {
  try {
    const body = (await response.json()) as { error?: { code?: unknown; message?: unknown; minimum_version?: unknown; update_url?: unknown; reason?: unknown } };
    const text = (value: unknown) => (typeof value === 'string' ? value : null);
    return {
      code: typeof body.error?.code === 'string' ? body.error.code : null,
      detail: typeof body.error?.message === 'string' ? body.error.message : null,
      upgrade: { minimumVersion: text(body.error?.minimum_version), updateUrl: text(body.error?.update_url), reason: text(body.error?.reason) },
    };
  } catch {
    return { code: null, detail: null, upgrade: { minimumVersion: null, updateUrl: null, reason: null } };
  }
}

/**
 * In-memory cache for account data. Every entry records the owner it was
 * fetched for and is returned only to that owner, so a switched account can
 * never read the previous account's data even before the cache is cleared.
 */
export class AccountCache {
  readonly #entries = new Map<string, { ownerId: string; value: unknown }>();
  #ownerId: string | null = null;

  setOwner(ownerId: string | null) {
    if (ownerId !== this.#ownerId) this.#entries.clear();
    this.#ownerId = ownerId;
  }

  get(key: string): unknown {
    const entry = this.#entries.get(key);
    return entry && this.#ownerId && entry.ownerId === this.#ownerId ? entry.value : undefined;
  }

  /** Stores a value fetched for `ownerId`; ignored when that owner is no longer current. */
  set(key: string, value: unknown, ownerId: string) {
    if (ownerId === this.#ownerId) this.#entries.set(key, { ownerId, value });
  }

  get size() {
    return this.#entries.size;
  }

  clear() {
    this.#entries.clear();
    this.#ownerId = null;
  }
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * Native port of the web AccountSession (DC-003): one place that attaches the
 * bearer token, rejects foreign-account late responses and signs out on 401.
 */
export class AccountSession {
  #session: Session | null = null;
  #epoch = 0;
  #locked = false;
  readonly #requests = new Set<AbortController>();

  constructor(
    private readonly apiUrl: string,
    readonly cache: AccountCache,
    private readonly changed: (session: Session | null) => void,
    private readonly expired: () => void,
    private readonly fetchImpl: Fetch = (input, init) => fetch(input, init),
    private readonly compat?: CompatHooks,
  ) {}

  get current() {
    return this.#session;
  }

  get ownerId() {
    return this.#session?.user.id ?? null;
  }

  allowSignIn() {
    this.#locked = false;
  }

  accept(session: Session | null) {
    if (this.#locked && session) return;
    // A different account, or no account: drop every cached value and abort
    // in-flight requests so a late response cannot reach the new account.
    if (!session || session.user.id !== this.#session?.user.id) this.#reset();
    this.#session = session;
    this.cache.setOwner(session?.user.id ?? null);
    this.changed(session);
  }

  #reset() {
    this.#epoch++;
    for (const request of this.#requests) request.abort();
    this.#requests.clear();
    this.cache.clear();
  }

  clear() {
    this.#reset();
    this.#session = null;
    this.changed(null);
  }

  signOut() {
    this.#locked = true;
    this.clear();
  }

  async request(path: string, init: RequestInit = {}): Promise<unknown> {
    const session = this.#session;
    if (!session || this.#locked) throw new Error('Sign in to continue.');
    if (!path.startsWith('/api/v1/') || path.includes('..')) throw new Error('Invalid API path.');
    const epoch = this.#epoch;
    const controller = new AbortController();
    const external = init.signal;
    const forward = () => controller.abort();
    if (external?.aborted) controller.abort();
    else external?.addEventListener('abort', forward, { once: true });
    this.#requests.add(controller);
    try {
      const headers = new Headers(init.headers);
      headers.set('Authorization', `Bearer ${session.access_token}`);
      for (const [name, value] of Object.entries(this.compat?.headers() ?? {})) headers.set(name, value);
      const response = await this.fetchImpl(`${this.apiUrl}${path}`, {
        ...init,
        headers,
        cache: 'no-store',
        signal: controller.signal,
        redirect: 'error',
      });
      if (epoch !== this.#epoch) throw new Error('Account changed.');
      if (response.status === 401) {
        // Expired or revoked on the server: never keep showing its data.
        this.signOut();
        this.expired();
        throw new SessionExpiredError();
      }
      if (!response.ok) {
        const { code, detail, upgrade } = await errorBody(response);
        // DC-051: the server no longer supports this build. The update screen replaces the app; the caller still gets an error.
        if (response.status === 426 && code === 'UPGRADE_REQUIRED') this.compat?.upgradeRequired(upgrade);
        throw new ApiError(
          response.status === 503 ? 'Sign-in service is unavailable. Try again later.' : 'The request could not be completed.',
          response.status,
          code,
          detail,
        );
      }
      const data: unknown = response.status === 204 ? null : await response.json();
      if (epoch !== this.#epoch) throw new Error('Account changed.');
      return data;
    } finally {
      external?.removeEventListener('abort', forward);
      this.#requests.delete(controller);
    }
  }
}
