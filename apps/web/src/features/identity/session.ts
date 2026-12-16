import { clearTaskDrafts } from '../tasks/drafts';
import type { QueryClient } from '@tanstack/react-query';
import type { Session } from '@supabase/supabase-js';

/** A failed API call. `message` stays generic; `code` and `detail` carry the server's ErrorEnvelope. */
export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code: string | null, readonly detail: string | null) { super(message); }
}

async function errorBody(response: Response): Promise<{ code: string | null; detail: string | null }> {
  try {
    const body = await response.json() as { error?: { code?: unknown; message?: unknown } };
    return { code: typeof body.error?.code === 'string' ? body.error.code : null, detail: typeof body.error?.message === 'string' ? body.error.message : null };
  } catch { return { code: null, detail: null }; }
}

export class AccountSession {
  #session: Session | null = null;
  #epoch = 0;
  #locked = false;
  readonly #requests = new Set<AbortController>();
  constructor(private readonly cache: QueryClient, private readonly changed: (session: Session | null) => void) {}
  get current() { return this.#session; }
  allowSignIn() { this.#locked = false; }
  accept(session: Session | null) {
    if (this.#locked && session) return;
    if (this.#session && this.#session.user.id !== session?.user.id) clearTaskDrafts();
    // Late responses must never repopulate another account's UI/cache.
    if (session?.access_token !== this.#session?.access_token || session?.user.id !== this.#session?.user.id) this.clear();
    this.#session = session;
    this.changed(session);
  }
  clear() {
    this.#epoch++;
    for (const request of this.#requests) request.abort();
    this.#requests.clear();
    void this.cache.cancelQueries();
    this.cache.clear();
    this.#session = null;
    this.changed(null);
  }
  signOut() { this.#locked = true; clearTaskDrafts(); this.clear(); }
  async request(path: string, init: RequestInit = {}) {
    if (!this.#session || this.#locked) throw new Error('Sign in to continue.');
    if (!path.startsWith('/api/v1/') || path.includes('..')) throw new Error('Invalid API path.');
    const epoch = this.#epoch;
    const controller = new AbortController();
    // A caller's own signal (e.g. Cancel during a voice upload) also aborts the request.
    const external = init.signal;
    const forward = () => controller.abort();
    if (external?.aborted) controller.abort(); else external?.addEventListener('abort', forward, { once: true });
    this.#requests.add(controller);
    try {
      const headers = new Headers(init.headers);
      headers.set('Authorization', `Bearer ${this.#session.access_token}`);
      const response = await fetch(path, { ...init, headers, cache: 'no-store', signal: controller.signal, redirect: 'error' });
      if (epoch !== this.#epoch) throw new Error('Account changed.');
      if (response.status === 401) { this.signOut(); throw new Error('Your session has expired. Please sign in again.'); }
      if (!response.ok) {
        const { code, detail } = await errorBody(response);
        throw new ApiError(response.status === 503 ? 'Sign-in service is unavailable. Try again later.' : 'The request could not be completed.', response.status, code, detail);
      }
      const data: unknown = response.status === 204 ? null : await response.json();
      if (epoch !== this.#epoch) throw new Error('Account changed.');
      return data;
    } finally { external?.removeEventListener('abort', forward); this.#requests.delete(controller); }
  }
}
