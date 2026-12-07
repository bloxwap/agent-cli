import { expect, test, vi } from 'vitest';
import { roundPrice, roundSize } from '../src/core/meta.js';

vi.mock('@bloxwap/hyperliquid/utils', () => ({
  formatSize: vi.fn(() => '0'),
  formatPrice: vi.fn(() => '0'),
}));

test('roundSize and roundPrice reject zero outputs from formatter', () => {
  expect(() => roundSize('1', 0)).toThrow(/Size rounds to zero/);
  expect(() => roundPrice('1', 0)).toThrow(/Price rounds to zero/);
});
