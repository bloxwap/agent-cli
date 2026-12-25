import { batchModify } from '@bloxwap/hyperliquid/api/exchange/batchModify';
import { cancel } from '@bloxwap/hyperliquid/api/exchange/cancel';
import { cancelByCloid } from '@bloxwap/hyperliquid/api/exchange/cancelByCloid';
import { order } from '@bloxwap/hyperliquid/api/exchange/order';
import { setReferrer } from '@bloxwap/hyperliquid/api/exchange/setReferrer';
import { updateLeverage } from '@bloxwap/hyperliquid/api/exchange/updateLeverage';
import { HttpTransport } from '@bloxwap/hyperliquid/transport/http';
import type { AbstractViemLocalAccount } from '@bloxwap/hyperliquid/signing';
import { MetaCache, metaCache } from './meta.js';
export type Signer = AbstractViemLocalAccount;
export interface ExchangeAdapter {
  order(params: Record<string, unknown>): Promise<unknown>;
  cancel(params: Record<string, unknown>): Promise<unknown>;
  cancelByCloid(params: Record<string, unknown>): Promise<unknown>;
  batchModify(params: Record<string, unknown>): Promise<unknown>;
  updateLeverage(params: Record<string, unknown>): Promise<unknown>;
  setReferrer?(params: { code: string }): Promise<unknown>;
}
function createExchangeAdapter(
  transport: HttpTransport,
  wallet: Signer,
  nonceManager?: () => Promise<number>,
): ExchangeAdapter {
  const config = { transport, wallet, nonceManager };
  return {
    order: (params) => order(config, params as never),
    cancel: (params) => cancel(config, params as never),
    cancelByCloid: (params) => cancelByCloid(config, params as never),
    batchModify: (params) => batchModify(config, params as never),
    updateLeverage: (params) => updateLeverage(config, params as never),
    setReferrer: (params) => setReferrer(config, params),
  };
}
const readClients = new Map<
  'mainnet' | 'testnet',
  { transport: HttpTransport; meta: MetaCache }
>();
export function createClients(
  network: 'mainnet' | 'testnet',
  signer?: Signer,
  nonce?: () => Promise<number>,
) {
  let reads = readClients.get(network);
  if (!reads) {
    const transport = new HttpTransport({ isTestnet: network === 'testnet' });
    const meta = metaCache(network);
    reads = { transport, meta };
    readClients.set(network, reads);
  }
  const { transport, meta } = reads;
  return {
    meta,
    exchange: signer
      ? createExchangeAdapter(transport, signer, nonce)
      : undefined,
  };
}
