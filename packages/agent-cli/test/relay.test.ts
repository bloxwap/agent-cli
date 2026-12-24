import { quoteFixture } from './fixtures.js';
import { expect, test, vi } from 'vitest';
import {
  RelayClient,
  PERPS_USDC,
  validateQuote,
  type QuoteRequest,
} from '../src/funding/relay.js';

test('Relay request uses perps destination and parses fees/address', async () => {
  const fetcher = vi.fn(
    async () => new Response(JSON.stringify(quoteFixture)),
  ) as unknown as typeof fetch;
  const client = new RelayClient('https://api.relay.link', fetcher);
  const request: QuoteRequest = {
    user: '0x' + 'a'.repeat(40),
    recipient: '0x' + 'a'.repeat(40),
    originChainId: 42161,
    originCurrency: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
    amount: '10000000',
    destinationChainId: 1337,
    destinationCurrency: PERPS_USDC,
    useDepositAddress: true,
    tradeType: 'EXACT_INPUT',
  };
  const quote = await client.quote(request);
  expect(validateQuote(quote, request, 6, 0)).toMatchObject({
    depositId: 'deposit-1',
    expectedReceived: '100000000',
    fees: {
      app: { amount: '10' },
      gas: { amount: '20' },
      relayer: { amount: '30' },
    },
  });
});
