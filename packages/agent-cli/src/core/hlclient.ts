import { ExchangeClient } from '@bloxwap/hyperliquid/api/exchange/client';
import { InfoClient } from '@bloxwap/hyperliquid/api/info/client';
import { SubscriptionClient } from '@bloxwap/hyperliquid/api/subscription/client';
import { HttpTransport } from '@bloxwap/hyperliquid/transport/http';
import { WebSocketTransport } from '@bloxwap/hyperliquid/transport/websocket';
import type { AbstractViemLocalAccount } from '@bloxwap/hyperliquid/signing';
import { MetaCache, metaCache } from './meta.js';
export {
  MetaCache,
  metaCache,
  roundPrice,
  roundSize,
  type Market,
} from './meta.js';
export type Signer = AbstractViemLocalAccount;
// Bound SDK generic depth at the adapter boundary; runtime clients remain unchanged.
const Exchange = ExchangeClient as unknown as new (options: {
  transport: HttpTransport;
  wallet: Signer;
  nonceManager?: () => Promise<number>;
}) => ExchangeAdapter;
export interface ExchangeAdapter {
  order(params: Record<string, unknown>): Promise<unknown>;
  cancel(params: Record<string, unknown>): Promise<unknown>;
  cancelByCloid(params: Record<string, unknown>): Promise<unknown>;
  batchModify(params: Record<string, unknown>): Promise<unknown>;
  updateLeverage(params: Record<string, unknown>): Promise<unknown>;
  setReferrer?(params: { code: string }): Promise<unknown>;
}
const readClients = new Map<
  'mainnet' | 'testnet',
  { transport: HttpTransport; info: InfoClient; meta: MetaCache }
>();
export function createClients(
  network: 'mainnet' | 'testnet',
  signer?: Signer,
  nonce?: () => Promise<number>,
) {
  let reads = readClients.get(network);
  if (!reads) {
    const transport = new HttpTransport({ isTestnet: network === 'testnet' });
    const info = new InfoClient({ transport });
    const meta = metaCache(network);
    reads = { transport, info, meta };
    readClients.set(network, reads);
  }
  const { transport, info, meta } = reads;
  return {
    info,
    meta,
    exchange: signer
      ? new Exchange({ transport, wallet: signer, nonceManager: nonce })
      : undefined,
    subscriptions: () => {
      const transport = new WebSocketTransport({
        isTestnet: network === 'testnet',
      });
      return { transport, client: new SubscriptionClient({ transport }) };
    },
  };
}
