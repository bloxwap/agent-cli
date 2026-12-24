import { expect, test } from 'vitest';
import { advanceDeposit } from '../src/funding/status.js';
import type { Deposit } from '../src/funding/store.js';
import { quoteFixture } from './fixtures.js';
test('settlement requires Relay success plus attributed ledger evidence', () => {
  const deposit = {
    quote: quoteFixture,
    state: 'awaiting_funds',
    baseline: '2',
    id: 'one',
    network: 'testnet',
    recipient: 'master',
    route: 'route',
    expiresAt: 2000000000000,
    createdAt: 0,
    completedSteps: [],
  } satisfies Deposit;
  expect(advanceDeposit(deposit, 'success')).toBe('pending');
  expect(advanceDeposit(deposit, 'success', { ledgerCredit: '1' })).toBe(
    'settled',
  );
  expect(advanceDeposit(deposit, 'failed')).toBe('pending');
  expect(advanceDeposit({ ...deposit, state: 'settled' }, 'failed')).toBe(
    'settled',
  );
});
