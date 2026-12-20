import type { PurchaseProof } from '../subscription/purchases';
import { parsePurchaseResult, parseWallet, type PurchaseResult, type WalletView } from './model';

export type Requester = (path: string, init?: RequestInit) => Promise<unknown>;

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

/** DC-067 endpoints (PR #93). The caller never sends a unit count, product or price: the server decides. */
export function createUsageApi(request: Requester) {
  return {
    async readWallet(): Promise<WalletView> {
      const wallet = parseWallet(await request('/api/v1/wallet', { method: 'GET', headers: { Accept: 'application/json' } }));
      if (!wallet) throw new Error('Unexpected wallet response.');
      return wallet;
    },
    async submitPurchase(proof: PurchaseProof): Promise<PurchaseResult> {
      const result = parsePurchaseResult(await request('/api/v1/wallet/purchases', json('POST', { platform: proof.platform, token: proof.token })));
      if (!result) throw new Error('Unexpected purchase response.');
      return result;
    },
  };
}
export type UsageApi = ReturnType<typeof createUsageApi>;
