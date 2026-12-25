import { formatPrice, formatSize } from '@bloxwap/hyperliquid/utils';
import { AgentCliError } from '../errors/index.js';
import { hlInfo } from './http.js';

export interface Market {
  name: string;
  szDecimals: number;
  maxLeverage: number;
  asset: number;
}

const POSITIVE_DECIMAL_RE = /^\d+(\.\d+)?$/;

export class MetaCache {
  private markets = new Map<string, Market>();
  private byAsset = new Map<number, Market>();
  private updated = 0;
  private refreshing?: Promise<void>;
  constructor(
    private fetchMeta: () => Promise<{
      universe: { name: string; szDecimals: number; maxLeverage: number }[];
    }>,
    private ttl = 60_000,
  ) {}
  async refresh() {
    if (this.refreshing) return this.refreshing;
    const run = (async () => {
      const meta = await this.fetchMeta();
      if (
        !meta ||
        typeof meta !== 'object' ||
        !Array.isArray(meta.universe) ||
        meta.universe.some(
          (market) =>
            !market ||
            typeof market !== 'object' ||
            typeof market.name !== 'string' ||
            !market.name ||
            !Number.isInteger(market.szDecimals) ||
            market.szDecimals < 0 ||
            market.szDecimals > 6 ||
            !Number.isInteger(market.maxLeverage) ||
            market.maxLeverage < 1,
        )
      )
        throw new AgentCliError('UPSTREAM_ERROR', 'Invalid market metadata');
      const markets = new Map<string, Market>();
      const byAsset = new Map<number, Market>();
      for (let asset = 0; asset < meta.universe.length; asset++) {
        const entry = { ...meta.universe[asset], asset };
        markets.set(entry.name, entry);
        byAsset.set(asset, entry);
      }
      this.markets = markets;
      this.byAsset = byAsset;
      this.updated = Date.now();
    })();
    this.refreshing = run;
    try {
      await run;
    } finally {
      if (this.refreshing === run) this.refreshing = undefined;
    }
  }
  async lookup(coin: string) {
    if (Date.now() - this.updated > this.ttl) await this.refresh();
    const market = this.markets.get(coin);
    if (!market)
      throw new AgentCliError('UNKNOWN_MARKET', `Unknown market ${coin}`);
    return market;
  }
  async lookupByAsset(asset: number) {
    if (Date.now() - this.updated > this.ttl) await this.refresh();
    const market = this.byAsset.get(asset);
    if (!market)
      throw new AgentCliError('UNKNOWN_MARKET', `Unknown asset ${asset}`);
    return market;
  }
}

export function roundSize(size: string, szDecimals: number) {
  if (
    typeof size !== 'string' ||
    !POSITIVE_DECIMAL_RE.test(size) ||
    !Number.isFinite(Number(size)) ||
    Number(size) <= 0
  )
    throw new AgentCliError('INVALID_SIZE', 'Size must be positive');
  if (!Number.isInteger(szDecimals) || szDecimals < 0 || szDecimals > 6)
    throw new AgentCliError('INVALID_SIZE', 'Invalid market size precision');
  let rounded: string;
  try {
    rounded = formatSize(size, szDecimals);
  } catch (error) {
    throw new AgentCliError(
      'INVALID_SIZE',
      error instanceof Error ? error.message : 'Invalid size',
    );
  }
  if (Number(rounded) <= 0)
    throw new AgentCliError('INVALID_SIZE', 'Size rounds to zero');
  return rounded;
}

export function roundPrice(price: string, szDecimals: number) {
  if (
    typeof price !== 'string' ||
    !POSITIVE_DECIMAL_RE.test(price) ||
    !Number.isFinite(Number(price)) ||
    Number(price) <= 0
  )
    throw new AgentCliError('INVALID_PRICE', 'Price must be positive');
  if (!Number.isInteger(szDecimals) || szDecimals < 0 || szDecimals > 6)
    throw new AgentCliError('INVALID_PRICE', 'Invalid market price precision');
  let rounded: string;
  try {
    rounded = formatPrice(price, szDecimals);
  } catch (error) {
    throw new AgentCliError(
      'INVALID_PRICE',
      error instanceof Error ? error.message : 'Invalid price',
    );
  }
  if (Number(rounded) <= 0)
    throw new AgentCliError('INVALID_PRICE', 'Price rounds to zero');
  return rounded;
}

const metaCaches = new Map<'mainnet' | 'testnet', MetaCache>();

export function metaCache(network: 'mainnet' | 'testnet'): MetaCache {
  let cache = metaCaches.get(network);
  if (!cache) {
    cache = new MetaCache(() =>
      hlInfo<{
        universe: { name: string; szDecimals: number; maxLeverage: number }[];
      }>(network, 'meta'),
    );
    metaCaches.set(network, cache);
  }
  return cache;
}
