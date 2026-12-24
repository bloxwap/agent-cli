import { expect, test } from 'vitest';
import { PaperStore } from '../src/paper/store.js';
import {
  applyFill,
  initialPaperState,
  restOrder,
} from '../src/paper/simulator.js';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { waitForLockContender } from './test-helpers.js';
let counter = 0;
const store = () =>
  new PaperStore(
    join(homedir(), '.bloxwap', `paper-test-${process.pid}-${counter++}`),
  );
async function readArchivedTrades(paper: PaperStore) {
  const { sessionId } = await paper.load();
  try {
    return (await readFile(paper.tradesPath, 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { sessionId?: string; px: string; sz: string })
      .filter((trade) => trade.sessionId === sessionId);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}
test('store round-trips state and archives trades', async () => {
  const paper = store();
  await paper.reset(5000);
  expect((await paper.load()).startingBalance).toBe('5000');
  const oid = await paper.update((state) => {
    applyFill(state, {
      coin: 'BTC',
      side: 'B',
      sz: '1',
      px: '100',
      taker: true,
      builderFee: 10,
      now: 1,
    });
    return restOrder(state, {
      coin: 'BTC',
      side: 'A',
      sz: '1',
      limitPx: '101',
      reduceOnly: false,
      tif: 'Gtc',
      now: 2,
    }).oid;
  });
  expect(oid).toBe(1);
  const loaded = await paper.load();
  expect(loaded.positions[0].size).toBe('1');
  expect(loaded.orders[0].limitPx).toBe('101');
  expect(loaded.trades).toHaveLength(1);
  const archived = await readArchivedTrades(paper);
  expect(archived).toHaveLength(1);
  expect(archived[0]).toMatchObject({ px: '100', sz: '1' });
  const journal = await readFile(join(paper.directory, 'trades.jsonl'), 'utf8');
  expect(journal.trim().split('\n')).toHaveLength(1);
});
test('missing state starts at 10000 and reset restores a clean account', async () => {
  const paper = store();
  const fresh = await paper.load();
  expect(fresh).toMatchObject({
    version: 1,
    startingBalance: '10000',
    balance: '10000',
    positions: [],
    orders: [],
  });
  await paper.update((state) => {
    applyFill(state, {
      coin: 'BTC',
      side: 'B',
      sz: '1',
      px: '100',
      taker: true,
      builderFee: 10,
      now: 1,
    });
  });
  await paper.reset(250);
  const reset = await paper.load();
  expect(reset.balance).toBe('250');
  expect(reset.positions).toEqual([]);
  expect(await readArchivedTrades(paper)).toEqual([]);
});
test('updates serialize through the lock and compose', async () => {
  const paper = store();
  await paper.reset(1000);
  let enteredFirst!: () => void;
  let releaseFirst!: () => void;
  const firstInside = new Promise<void>((resolve) => (enteredFirst = resolve));
  const holdFirst = new Promise<void>((resolve) => (releaseFirst = resolve));
  const first = paper.update(async (state) => {
    enteredFirst();
    await holdFirst;
    state.balance = String(Number(state.balance) - 100);
    state.realizedPnl = String(Number(state.realizedPnl) - 100);
    return 'first';
  });
  let second!: Promise<string>;
  try {
    await firstInside;
    const secondWaiting = waitForLockContender(paper.statePath + '.lock');
    second = paper.update((state) => {
      state.balance = String(Number(state.balance) - 200);
      state.realizedPnl = String(Number(state.realizedPnl) - 200);
      return 'second';
    });
    await secondWaiting;
  } finally {
    releaseFirst();
  }
  expect(await first).toBe('first');
  expect(await second).toBe('second');
  expect((await paper.load()).balance).toBe('700');
});
test('initialPaperState validates the starting balance', () => {
  expect(() => initialPaperState(0)).toThrow(
    expect.objectContaining({ code: 'CONFIG_INVALID' }),
  );
  expect(() => initialPaperState(-5)).toThrow(
    expect.objectContaining({ code: 'CONFIG_INVALID' }),
  );
});
