import { creativeProblems, type AdAdapter, type AdsMode, type Creative } from './core';
import { PRODUCTION_SPONSORS, TEST_SPONSORS } from './sponsors';

/**
 * The web adapter: serves a bundled sponsored creative. It makes no network request at all, so a free session's "ad request" is a
 * local lookup, and a paid session never reaches it. Test creatives only in test mode, production creatives only in production mode.
 */
export class SponsoredAdapter implements AdAdapter {
  readonly provider = 'Direct sponsor';
  constructor(private readonly mode: AdsMode, private readonly production: readonly Creative[] = PRODUCTION_SPONSORS, private readonly test: readonly Creative[] = TEST_SPONSORS) {}

  async request(): Promise<Creative | null> {
    if (this.mode === 'off') return null;
    const list = this.mode === 'test' ? this.test : this.production;
    return list.find(creative => creative.test === (this.mode === 'test') && creativeProblems(creative).length === 0) ?? null;
  }
}
