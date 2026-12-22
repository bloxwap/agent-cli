import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
  decimalNumber,
  formatUsdc,
  parseUsdc,
} from '../src/funding/amounts.js';
import { renderQr } from '../src/funding/qr.js';
import {
  PERPS_USDC,
  parseQuote,
  RelayClient,
  validateQuote,
  type QuoteRequest,
  type RelayQuote,
} from '../src/funding/relay.js';
import {
  signatureSteps,
  submitDepositSignature,
} from '../src/funding/signatures.js';
import {
  abandonDeposit,
  advanceDeposit,
  assertDepositsSettled,
  matchLedgerDeposit,
  pollDeposits,
} from '../src/funding/status.js';
import {
  depositPath,
  readDeposits,
  selectDeposit,
  writeDeposits,
  type Deposit,
} from '../src/funding/store.js';
import { paperStateSchema } from '../src/paper/schema.js';
import { PaperStore } from '../src/paper/store.js';
import {
  accountEquity,
  accrueFunding,
  applyFill,
  assertInitialMargin,
  initialPaperState,
  liquidate,
  liquidationPx,
  matchOrders,
  restOrder,
  walkBook,
  type PaperBook,
} from '../src/paper/simulator.js';
import {
  paperAccountState,
  paperData,
  paperExchange,
  paperOpenOrders,
  paperTradingServices,
  validateBook,
  type PaperData,
} from '../src/paper/services.js';
import { PaperEngine } from '../src/paper/engine.js';
import { Runner } from '../src/runner/lifecycle.js';
import { migrate } from '../src/core/config.js';
import { quoteFixture } from './fixtures.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  vi.stubGlobal('fetch', originalFetch);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const ADDR_A = '0x' + 'a'.repeat(40);
const ADDR_B = '0x' + 'b'.repeat(40);
const CLOID_1 = '0x' + 'aa'.repeat(16);
const CLOID_2 = '0x' + 'bb'.repeat(16);

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeDeposit(overrides: Partial<Deposit> = {}): Deposit {
  const quote = structuredClone(quoteFixture);
  quote.details.expiresAt = Date.now() + 60_000;
  return {
    id: 'dep-1',
    network: 'testnet',
    recipient: ADDR_A,
    route: 'arbitrum:usdc',
    quote,
    expiresAt: Date.now() + 60_000,
    state: 'awaiting_funds',
    baseline: '0',
    createdAt: Date.now() - 10_000,
    completedSteps: [],
    ...overrides,
  };
}

const SIGN_WALLET = privateKeyToAccount(generatePrivateKey());
const DEFAULT_EIP712_SIGN = {
  signatureKind: 'eip712',
  domain: { name: 'Relay', version: '1', chainId: 42161 },
  types: { Authorize: [{ name: 'nonce', type: 'uint256' }] },
  primaryType: 'Authorize',
  message: { nonce: '1' },
};

function makeSigQuote(
  overrides: {
    sign?: unknown;
    post?: unknown;
    check?: { endpoint: string; method: string };
  } = {},
): RelayQuote {
  const quote = structuredClone(quoteFixture);
  quote.details.recipient = SIGN_WALLET.address;
  quote.steps = [
    {
      id: 'sig-step',
      kind: 'signature',
      requestId: 'dep-sig',
      depositAddress: ADDR_A,
      items: [
        {
          status: 'incomplete',
          data: {
            sign: 'sign' in overrides ? overrides.sign : DEFAULT_EIP712_SIGN,
            post:
              'post' in overrides
                ? overrides.post
                : {
                    method: 'POST',
                    endpoint: '/authorize',
                    body: { nonce: 1 },
                  },
          },
          ...(overrides.check ? { check: overrides.check } : {}),
        },
      ],
    },
  ];
  return quote;
}

describe('funding/amounts coverage', () => {
  test('validates decimals, decimal strings, and scientific notation expansion', () => {
    expect(() => parseUsdc('1', -1)).toThrow(RangeError);
    expect(() => parseUsdc('1', 31)).toThrow(RangeError);
    expect(() => formatUsdc(1n, 1.5)).toThrow(RangeError);
    expect(() => parseUsdc('not-a-number', 6)).toThrow(
      /Expected nonnegative decimal string/,
    );
    expect(() => decimalNumber(Number.NaN)).toThrow(/Expected finite decimal/);
    expect(() => decimalNumber(Number.POSITIVE_INFINITY)).toThrow(
      /Expected finite decimal/,
    );
    expect(decimalNumber(-1e-7)).toBe('-0.0000001');
    expect(decimalNumber(1.25e21)).toBe('1250000000000000000000');
  });
});

describe('funding/qr coverage', () => {
  test('renders disabled, default stderr, svg file, and png file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bloxwap-qr-cov-'));
    try {
      expect(await renderQr('hello', { enabled: false })).toEqual({
        qrAscii: null,
        qrPath: null,
      });

      const writeSpy = vi
        .spyOn(process.stderr, 'write')
        .mockReturnValue(true);
      const defaultResult = await renderQr('hello-default');
      expect(defaultResult.qrAscii).toBeTruthy();
      expect(defaultResult.qrPath).toBeNull();
      expect(writeSpy).toHaveBeenCalledTimes(1);
      writeSpy.mockRestore();

      const svgPath = join(dir, 'code.svg');
      const svgResult = await renderQr('hello-svg', {
        path: svgPath,
        stderr: () => {},
      });
      expect(svgResult.qrPath).toBe(svgPath);
      expect(await readFile(svgPath, 'utf8')).toContain('<svg');

      const pngPath = join(dir, 'code.png');
      const pngResult = await renderQr('hello-png', {
        path: pngPath,
        stderr: () => {},
      });
      expect(pngResult.qrPath).toBe(pngPath);
      const pngBuf = await readFile(pngPath);
      expect(pngBuf[0]).toBe(0x89);
      expect(pngBuf[1]).toBe(0x50);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('funding/relay coverage', () => {
  test('RelayClient quote errors, status success/error, parseQuote fallbacks, and validateQuote edges', async () => {
    const req: QuoteRequest = {
      user: ADDR_A,
      recipient: ADDR_A,
      originChainId: 42161,
      originCurrency: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
      amount: '10000000',
      destinationChainId: 1337,
      destinationCurrency: PERPS_USDC,
      useDepositAddress: true,
      tradeType: 'EXACT_INPUT',
    };

    const failClient = new RelayClient('https://relay.example', async () => {
      throw new Error('boom');
    });
    await expect(failClient.quote(req)).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
    });
    await expect(failClient.status('req-1')).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
    });

    const okClient = new RelayClient('https://relay.example', async () =>
      jsonResponse({ status: 'pending', txHashes: ['0x123'] }),
    );
    expect(await okClient.status('req-1')).toMatchObject({
      status: 'pending',
      txHashes: ['0x123'],
    });

    // Missing depositAddress / requestId
    const missingReqId = structuredClone(quoteFixture);
    delete missingReqId.steps[0].requestId;
    expect(() => parseQuote(missingReqId)).toThrow(
      /Quote missing deposit address\/requestId/,
    );

    // Fee/minAmount/expiresAt fallbacks
    const withAppFees = structuredClone(quoteFixture);
    withAppFees.fees = { appFees: { amount: '5' } };
    delete withAppFees.details.minAmount;
    delete withAppFees.details.expiresAt;
    expect(parseQuote(withAppFees)).toMatchObject({
      fees: { app: { amount: '5' }, gas: null, relayer: null },
      minAmount: '0',
      expiresAt: 0,
    });

    const emptyFees = structuredClone(quoteFixture);
    emptyFees.fees = {};
    expect(parseQuote(emptyFees).fees).toMatchObject({
      app: null,
      gas: null,
      relayer: null,
    });

    // Solana base58 address validation
    const solQuote = structuredClone(quoteFixture);
    const solCurrency = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
    const solDeposit = '11111111111111111111111111111111';
    solQuote.steps[0].depositAddress = solDeposit;
    solQuote.details.currencyIn!.currency.address = solCurrency;
    solQuote.details.currencyIn!.currency.chainId = 792703809;
    solQuote.details.expiresAt = Date.now() + 60_000;
    const solReq: QuoteRequest = {
      ...req,
      originChainId: 792703809,
      originCurrency: solCurrency,
    };
    expect(validateQuote(solQuote, solReq, 6).depositAddress).toBe(solDeposit);

    // Duplicate step IDs
    const dupQuote = structuredClone(quoteFixture);
    dupQuote.details.expiresAt = Date.now() + 60_000;
    dupQuote.steps.push(structuredClone(dupQuote.steps[0]));
    expect(() => validateQuote(dupQuote, req, 6)).toThrow(
      /duplicate step IDs/,
    );
  });
});

describe('funding/signatures coverage', () => {
  test('rejects non-EIP-712 payloads, validates signatures, endpoints, expired quotes, and GET reconciliation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bloxwap-sig-cov-'));
    const path = join(dir, 'deposits.json');
    const validSig = await SIGN_WALLET.signTypedData({
      domain: DEFAULT_EIP712_SIGN.domain,
      types: DEFAULT_EIP712_SIGN.types,
      primaryType: 'Authorize',
      message: { nonce: 1n },
    });
    const claimHash = createHash('sha256').update(validSig).digest('hex');
    try {
      // Primitive sign payload is rejected
      const rawSignDeposit = makeDeposit({
        id: 'dep-sig',
        recipient: SIGN_WALLET.address,
        quote: makeSigQuote({ sign: 'raw-string-payload' }),
      });
      expect(() => signatureSteps(rawSignDeposit)).toThrow(/EIP-712/);

      // Invalid signature format
      await expect(
        submitDepositSignature('dep-sig', 'sig-step:0', '0x1234', { path }),
      ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });

      // Default depositPath() and mainnet default base + matching account + default submit via fetch
      const defaultFile = depositPath();
      const mainnetDep = makeDeposit({
        id: 'dep-mainnet',
        network: 'mainnet',
        recipient: SIGN_WALLET.address,
        quote: makeSigQuote(),
      });
      await writeDeposits([mainnetDep], defaultFile);
      const fetchMock = vi.fn(async (_url: string | URL | Request) =>
        jsonResponse({ ok: true }),
      );
      vi.stubGlobal('fetch', fetchMock);
      try {
        const res = await submitDepositSignature(
          'dep-mainnet',
          'sig-step:0',
          validSig,
          { account: { network: 'mainnet', recipient: SIGN_WALLET.address } },
        );
        expect(res).toMatchObject({ depositId: 'dep-mainnet' });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(String(fetchMock.mock.calls[0][0])).toContain(
          'https://api.relay.link/authorize?signature=',
        );
      } finally {
        await rm(defaultFile, { force: true });
        await rm(defaultFile + '.lock', { force: true });
      }

      // Expired quote without claim
      const expiredDep = makeDeposit({
        id: 'dep-exp',
        recipient: SIGN_WALLET.address,
        quote: makeSigQuote(),
        expiresAt: Date.now() - 10_000,
      });
      await writeDeposits([expiredDep], path);
      await expect(
        submitDepositSignature('dep-exp', 'sig-step:0', validSig, { path }),
      ).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
        message: 'Deposit quote expired',
      });

      // Invalid post endpoint (missing / or // or wrong method)
      const badPostDep = makeDeposit({
        id: 'dep-badpost',
        recipient: SIGN_WALLET.address,
        quote: makeSigQuote({
          post: { method: 'GET', endpoint: '/authorize', body: {} },
        }),
      });
      await writeDeposits([badPostDep], path);
      await expect(
        submitDepositSignature('dep-badpost', 'sig-step:0', validSig, { path }),
      ).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });

      // Untrusted post destination (starts with '/' and not '//', but backslash changes URL origin)
      const backslashDep = makeDeposit({
        id: 'dep-evil',
        recipient: SIGN_WALLET.address,
        quote: makeSigQuote({
          post: { method: 'POST', endpoint: '/\\evil.example/steal', body: {} },
        }),
      });
      await writeDeposits([backslashDep], path);
      await expect(
        submitDepositSignature('dep-evil', 'sig-step:0', validSig, { path }),
      ).rejects.toMatchObject({
        code: 'POLICY_REJECTED',
        message: 'Untrusted signature destination',
      });

      // Step claim reconciliation: untrusted GET check origin
      const untrustedCheckDep = makeDeposit({
        id: 'dep-check-evil',
        recipient: SIGN_WALLET.address,
        quote: makeSigQuote({
          check: { method: 'GET', endpoint: 'https://evil.example/status' },
        }),
        expiresAt: Date.now() - 10_000, // expired quote WITH claim still enters reconciliation
        stepClaims: {
          'sig-step:0': { state: 'submitting', signatureHash: claimHash },
        },
      });
      await writeDeposits([untrustedCheckDep], path);
      await expect(
        submitDepositSignature('dep-check-evil', 'sig-step:0', validSig, { path }),
      ).rejects.toMatchObject({
        code: 'POLICY_REJECTED',
        message: 'Untrusted signature status destination',
      });

      // Step claim reconciliation: GET check returns 'complete'
      const checkCompleteDep = makeDeposit({
        id: 'dep-check-ok',
        recipient: SIGN_WALLET.address,
        quote: makeSigQuote({
          check: { method: 'GET', endpoint: '/intents/status/v3' },
        }),
        stepClaims: {
          'sig-step:0': { state: 'submitting', signatureHash: claimHash },
        },
      });
      await writeDeposits([checkCompleteDep], path);
      expect(
        await submitDepositSignature('dep-check-ok', 'sig-step:0', validSig, {
          path,
          check: async () => ({ status: 'complete' }),
        }),
      ).toEqual({ depositId: 'dep-check-ok', reconciled: true });

      // Step claim reconciliation: GET check returns 'success'
      await writeDeposits([checkCompleteDep], path);
      expect(
        await submitDepositSignature('dep-check-ok', 'sig-step:0', validSig, {
          path,
          check: async () => ({ status: 'success' }),
        }),
      ).toEqual({ depositId: 'dep-check-ok', reconciled: true });

      // Step claim reconciliation: default jsonRequest check returns 'pending' -> NETWORK_ERROR
      await writeDeposits([checkCompleteDep], path);
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => jsonResponse({ status: 'pending' })),
      );
      await expect(
        submitDepositSignature('dep-check-ok', 'sig-step:0', validSig, { path }),
      ).rejects.toMatchObject({ code: 'NETWORK_ERROR' });

      // Step already recorded in completedSteps during submit (covers !current.completedSteps.includes false branch)
      const raceDep = makeDeposit({
        id: 'dep-race',
        recipient: SIGN_WALLET.address,
        quote: makeSigQuote(),
      });
      await writeDeposits([raceDep], path);
      const raceRes = await submitDepositSignature(
        'dep-race',
        'sig-step:0',
        validSig,
        {
          path,
          submit: async () => {
            const current = await readDeposits(path);
            current[0].completedSteps = ['sig-step:0'];
            delete current[0].stepClaims;
            await writeDeposits(current, path);
            return { ok: true };
          },
        },
      );
      expect(raceRes).toMatchObject({ depositId: 'dep-race' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('funding/status and funding/store coverage', () => {
  test('matchLedgerDeposit, advanceDeposit, pollDeposits, assertDepositsSettled, abandonDeposit, and store validation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bloxwap-status-cov-'));
    const path = join(dir, 'deposits.json');
    try {
      // receivedDecimals > 8 and expected === 0n
      const highDecDep = makeDeposit({
        destinationTxHashes: ['0xhash1'],
      });
      highDecDep.quote.details.currencyOut.currency.decimals = 10;
      highDecDep.quote.details.currencyOut.amount = '10'; // 10 / 100 = 0n
      expect(matchLedgerDeposit(highDecDep, [], new Set())).toBeNull();

      // receivedDecimals > 8 with positive expected + various skipped updates
      highDecDep.quote.details.currencyOut.amount = '10000000000'; // 1.00000000
      const createdAt = highDecDep.createdAt;
      const syntheticHash = `${createdAt + 10}:1`;
      const emptyUsdcHash = `${createdAt + 20}:`;
      highDecDep.destinationTxHashes = [
        '0xused',
        '0xbadusdc',
        emptyUsdcHash,
        syntheticHash,
      ];
      const used = new Set(['0xused']);
      const matched = matchLedgerDeposit(
        highDecDep,
        [
          { time: createdAt + 1, hash: '0xother', delta: { type: 'withdraw' } },
          { time: createdAt - 1, hash: '0xother', delta: { type: 'deposit', usdc: '5' } },
          { time: createdAt + 2, hash: '0xused', delta: { type: 'deposit', usdc: '5' } },
          { time: createdAt + 3, hash: '0xnotdest', delta: { type: 'deposit', usdc: '5' } },
          { time: createdAt + 4, hash: '0xbadusdc', delta: { type: 'deposit', usdc: 'bad' } },
          { time: createdAt + 20, delta: { type: 'deposit' } }, // missing hash & missing usdc -> credit 0 < expected
          { time: createdAt + 10, delta: { type: 'deposit', usdc: '1' } }, // matches syntheticHash
        ],
        used,
      );
      expect(matched).toEqual({ hash: syntheticHash, usdc: '1' });

      // No matching update -> returns null at end of loop
      expect(
        matchLedgerDeposit(
          highDecDep,
          [{ time: createdAt + 20, delta: { type: 'deposit' } }],
          new Set(),
        ),
      ).toBeNull();

      // advanceDeposit refund statuses
      const activeDep = makeDeposit();
      expect(advanceDeposit(activeDep, 'refunded')).toBe('refunded');
      expect(advanceDeposit(activeDep, 'refund')).toBe('refunded');

      // pollDeposits when no active deposits: without and with pendingEvents
      const settledNoEvents = makeDeposit({
        id: 'dep-settled-1',
        state: 'settled',
      });
      await writeDeposits([settledNoEvents], path);
      expect(
        await pollDeposits('testnet', ADDR_A, '0', { path }),
      ).toHaveLength(1);

      const settledWithEvents = makeDeposit({
        id: 'dep-settled-2',
        state: 'settled',
        pendingEvents: [{ eventId: 'evt-1', state: 'settled' }],
      });
      await writeDeposits([settledWithEvents], path);
      expect(
        await pollDeposits('testnet', ADDR_A, '0', { path }),
      ).toHaveLength(1);
      expect((await readDeposits(path))[0].pendingEvents).toEqual([]);

      // pollDeposits with default relay & defaultLedger (testnet success) + 2 active deposits where 2nd has smaller createdAt + duplicate-case destinationTxHashes
      const depNewer = makeDeposit({
        id: 'dep-newer',
        createdAt: Date.now() - 1000,
        destinationTxHashes: ['0xABC', '0xabc'],
      });
      const depOlder = makeDeposit({
        id: 'dep-older',
        createdAt: Date.now() - 50_000,
      });
      await writeDeposits([depNewer, depOlder], path);
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string | URL | Request) => {
          const text = String(url);
          if (text.includes('/info')) return jsonResponse([]);
          if (text.includes('dep-older'))
            return jsonResponse({ status: 'success', destinationChainId: 1 }); // non-1337 skipped
          return jsonResponse({ status: 'waiting' });
        }),
      );
      const polledTestnet = await pollDeposits('testnet', ADDR_A, '0', {
        path,
      });
      expect(polledTestnet).toHaveLength(2);

      // pollDeposits mainnet default relay & defaultLedger failure + relay.status failure
      const mainnetDep = makeDeposit({
        id: 'dep-main-poll',
        network: 'mainnet',
      });
      await writeDeposits([mainnetDep], path);
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
          throw new Error('network down');
        }),
      );
      const polledMainnet = await pollDeposits('mainnet', ADDR_A, '0', {
        path,
      });
      expect(polledMainnet).toHaveLength(1);
      expect(polledMainnet[0].state).toBe('awaiting_funds');

      // assertDepositsSettled skipping other network, other recipient, and terminal deposits
      const otherNet = makeDeposit({ id: 'd-other-net', network: 'mainnet' });
      const otherRec = makeDeposit({ id: 'd-other-rec', recipient: ADDR_B });
      const termDep = makeDeposit({ id: 'd-term', state: 'settled' });
      const expDep = makeDeposit({
        id: 'd-exp',
        expiresAt: 1,
      });
      await writeDeposits([otherNet, otherRec, termDep, expDep], path);
      await assertDepositsSettled('testnet', ADDR_A, path, Date.now());
      expect(
        (await readDeposits(path)).find((d) => d.id === 'd-exp')?.state,
      ).toBe('expired');

      // abandonDeposit on already-terminal deposit
      await expect(abandonDeposit('d-term', path)).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
        message: 'Deposit is already terminal',
      });

      // funding/store.ts superRefine branches & selectDeposit branches
      const noHashCredit = makeDeposit({ ledgerCredit: '10' });
      await expect(writeDeposits([noHashCredit], path)).rejects.toThrow();

      const badSteps = makeDeposit({
        quote: makeSigQuote(),
        completedSteps: ['wrong:0'],
      });
      await expect(writeDeposits([badSteps], path)).rejects.toThrow();

      const badClaims = makeDeposit({
        quote: makeSigQuote(),
        stepClaims: {
          'wrong:0': {
            state: 'submitting',
            signatureHash: 'a'.repeat(64),
          },
        },
      });
      await expect(writeDeposits([badClaims], path)).rejects.toThrow();

      const dup1 = makeDeposit({ id: 'dup-id' });
      const dup2 = makeDeposit({ id: 'dup-id' });
      await expect(writeDeposits([dup1, dup2], path)).rejects.toThrow();

      const dupLedger1 = makeDeposit({ id: 'l1', ledgerHash: '0xdead' });
      const dupLedger2 = makeDeposit({ id: 'l2', ledgerHash: '0xDEAD' });
      await expect(
        writeDeposits([dupLedger1, dupLedger2], path),
      ).rejects.toThrow();

      // selectDeposit with account filter + missing/ambiguous error
      const dTest = makeDeposit({ id: 'shared', network: 'testnet' });
      const dMain = makeDeposit({ id: 'shared', network: 'mainnet' });
      expect(
        selectDeposit([dTest, dMain], 'shared', {
          network: 'mainnet',
          recipient: ADDR_A,
        }).network,
      ).toBe('mainnet');
      expect(() => selectDeposit([dTest, dMain], 'shared')).toThrow(
        /missing or ambiguous/,
      );
      expect(() =>
        selectDeposit([dTest], 'shared', {
          network: 'testnet',
          recipient: ADDR_B,
        }),
      ).toThrow(/missing or ambiguous/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('paper/schema and paper/store coverage', () => {
  test('schema rejects balance mismatch and duplicate identities/counters', () => {
    const base = initialPaperState(10_000, 1000);
    const badBalance = { ...structuredClone(base), balance: '9999' };
    expect(paperStateSchema.safeParse(badBalance).success).toBe(false);

    const badCounters = {
      ...structuredClone(base),
      orders: [
        {
          oid: 5,
          coin: 'BTC',
          side: 'B' as const,
          sz: '1',
          filledSz: '0',
          limitPx: '100',
          reduceOnly: false,
          tif: 'Gtc' as const,
          placedAt: 1000,
        },
      ],
    };
    expect(paperStateSchema.safeParse(badCounters).success).toBe(false);
  });

  test('PaperStore legacy session migration, readTrades, orderResult, orderOperation, and reset errors', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bloxwap-pstore-cov-'));
    try {
      const store = new PaperStore(join(dir, 'main'));

      // readTrades when trades.jsonl doesn't exist -> returns []
      expect(await store.readTrades()).toEqual([]);

      // Legacy state without sessionId + legacy trade line without sessionId
      const legacyDir = join(dir, 'legacy');
      await mkdir(legacyDir, { recursive: true });
      const legacyStore = new PaperStore(legacyDir);
      const rawState = initialPaperState(10_000, 12345) as unknown as Record<
        string,
        unknown
      >;
      delete rawState.sessionId;
      await writeFile(legacyStore.statePath, JSON.stringify(rawState));
      const legacyTrade = {
        tid: 1,
        time: 12345,
        coin: 'BTC',
        side: 'B',
        sz: '1',
        px: '100',
        fee: '0.045',
        feeRate: '0.00045',
        taker: true,
      };
      await writeFile(
        legacyStore.tradesPath,
        JSON.stringify(legacyTrade) + '\n',
      );
      const loadedLegacy = await legacyStore.load();
      expect(loadedLegacy.sessionId).toBe('legacy-12345');
      expect(await legacyStore.readTrades()).toHaveLength(1);

      // readTrades with terminated invalid JSON line -> throws non-ENOENT error
      await writeFile(legacyStore.tradesPath, '{invalid-json}\n');
      await expect(legacyStore.readTrades()).rejects.toThrow();

      // orderOperation replay (same requestHash) and conflict (different requestHash)
      const wire = { a: 0, b: true, p: '100', s: '1', c: CLOID_1 };
      const first = await store.orderOperation(wire, async () => ({
        resting: { oid: 1 },
      }));
      expect(first).toEqual({ resting: { oid: 1 } });

      const replayed = await store.orderOperation(wire, async () => {
        throw new Error('should not execute');
      });
      expect(replayed).toEqual({ resting: { oid: 1 } });

      await expect(
        store.orderOperation({ ...wire, s: '2' }, async () => ({})),
      ).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
        message: 'Paper cloid already belongs to a different order',
      });

      // Corrupted order-result file -> orderResult and orderOperation both rethrow non-ENOENT
      const st = await store.load();
      const key = createHash('sha256')
        .update(`${st.sessionId}:${CLOID_2.toLowerCase()}`)
        .digest('hex');
      const resultFile = join(store.directory, 'order-results', `${key}.json`);
      await mkdir(join(store.directory, 'order-results'), { recursive: true });
      await writeFile(resultFile, '{corrupt');
      await expect(store.orderResult(CLOID_2)).rejects.toThrow();
      await expect(
        store.orderOperation({ a: 0, c: CLOID_2 }, async () => ({})),
      ).rejects.toThrow();

      // reset() recovers from invalid JSON (CONFIG_INVALID) when previous is undefined
      await writeFile(store.statePath, '{corrupt');
      await store.reset(5_000);
      expect((await store.load()).startingBalance).toBe('5000');

      // reset() rethrows non-CONFIG_INVALID error from read() (startingBalance 1e-19 triggers INVALID_SIZE)
      const badStartStore = new PaperStore(join(dir, 'bad-start'), 1e-19);
      await expect(badStartStore.reset(5_000)).rejects.toMatchObject({
        code: 'INVALID_SIZE',
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('paper/simulator coverage', () => {
  test('covers equity, liquidationPx, applyFill, walkBook, assertInitialMargin, matchOrders, accrueFunding, and liquidate edges', () => {
    const s = initialPaperState(10_000, 1000);
    s.positions.push({
      coin: 'BTC',
      size: '1',
      entryPx: '100',
      leverage: { type: 'cross', value: 5 },
    });
    expect(() => accountEquity(s, {})).toThrow(/Current paper mark unavailable/);
    expect(() => accountEquity(s, { BTC: '0' })).toThrow(
      /Current paper mark unavailable/,
    );

    expect(
      liquidationPx(
        {
          coin: 'BTC',
          size: '0',
          entryPx: '100',
          leverage: { type: 'cross', value: 5 },
        },
        40,
      ),
    ).toBeNull();
    expect(
      Number(
        liquidationPx(
          {
            coin: 'BTC',
            size: '-1',
            entryPx: '100',
            leverage: { type: 'cross', value: 5 },
          },
          40,
        ),
      ),
    ).toBeGreaterThan(100);

    // applyFill errors & reduceOnly clamp & short partial close
    const s2 = initialPaperState(10_000, 1000);
    expect(() =>
      applyFill(s2, {
        coin: 'BTC',
        side: 'B',
        sz: '1',
        px: '100',
        taker: true,
        builderFee: 0,
        now: 1000,
        reduceOnly: true,
      }),
    ).toThrow(/Reduce-only fill would increase exposure/);
    expect(() =>
      applyFill(s2, {
        coin: 'BTC',
        side: 'B',
        sz: '0',
        px: '100',
        taker: true,
        builderFee: 0,
        now: 1000,
      }),
    ).toThrow(/Fill size and price must be positive/);

    // Open short -2 at 100, partially close 1 at 90 (covers closing=abs(signed), direction=-1n, !sameDirection keep entryPx)
    applyFill(s2, {
      coin: 'BTC',
      side: 'A',
      sz: '2',
      px: '100',
      taker: true,
      builderFee: 0,
      now: 1000,
    });
    const partialClose = applyFill(s2, {
      coin: 'BTC',
      side: 'B',
      sz: '1',
      px: '90',
      taker: false,
      builderFee: 0,
      now: 1001,
    });
    expect(partialClose.realizedPnl).toBe('10');
    expect(s2.positions[0].size).toBe('-1');
    expect(s2.positions[0].entryPx).toBe('100');

    // reduceOnly clamp sz > abs(position.size)
    const clamped = applyFill(s2, {
      coin: 'BTC',
      side: 'B',
      sz: '5',
      px: '95',
      taker: false,
      builderFee: 0,
      now: 1002,
      reduceOnly: true,
    });
    expect(clamped.sz).toBe('1');
    expect(s2.positions).toEqual([]);

    // walkBook reduceOnly flat, reduceOnly partial (< position), invalid level, zero-size level
    const s3 = initialPaperState(10_000, 1000);
    expect(
      walkBook(
        s3,
        { coin: 'BTC', side: 'A', sz: '1', reduceOnly: true },
        { bids: [{ px: '100', sz: '5' }], asks: [] },
        0,
        1000,
      ),
    ).toEqual({ filledSz: '0', avgPx: null, trades: [] });

    applyFill(s3, {
      coin: 'BTC',
      side: 'B',
      sz: '3',
      px: '100',
      taker: true,
      builderFee: 0,
      now: 1000,
    });
    const walkPartial = walkBook(
      s3,
      { coin: 'BTC', side: 'A', sz: '1', reduceOnly: true },
      {
        bids: [
          { px: '101', sz: '0' }, // take === 0n -> continue
          { px: '100', sz: '2' },
        ],
        asks: [],
      },
      0,
      1001,
    );
    expect(walkPartial.filledSz).toBe('1');

    expect(() =>
      walkBook(
        s3,
        { coin: 'BTC', side: 'B', sz: '1', reduceOnly: false },
        { bids: [], asks: [{ px: '0', sz: '1' }] },
        0,
        1002,
      ),
    ).toThrow(/Invalid paper book level/);

    // assertInitialMargin with another position missing from marks
    const s4 = initialPaperState(10_000, 1000);
    s4.positions.push({
      coin: 'ETH',
      size: '1',
      entryPx: '100',
      leverage: { type: 'cross', value: 1 },
    });
    expect(() => assertInitialMargin(s4, 'BTC', '1', '100', {})).toThrow(
      /Current paper mark unavailable/,
    );

    // matchOrders empty orders
    const s5 = initialPaperState(10_000, 1000);
    expect(matchOrders(s5, 'BTC', { markPx: '100' }, null, 0, 1000)).toEqual({
      fills: [],
      filledOids: [],
      cancelledOids: [],
      triggeredOids: [],
    });

    // restOrder with triggerIsMarket omitted + matchOrders trigger with no price
    restOrder(s5, {
      coin: 'BTC',
      side: 'A',
      sz: '1',
      limitPx: '105',
      reduceOnly: false,
      tif: 'Gtc',
      isTrigger: true,
      triggerPx: '105',
      tpsl: 'tp',
      now: 2000,
    });
    expect(s5.orders[0].triggerIsMarket).toBe(false);
    expect(matchOrders(s5, 'BTC', { time: 2000 }, null, 0, 2000).fills).toEqual(
      [],
    );

    // matchOrders staleTrade (book fresh, trade stale)
    const s6 = initialPaperState(10_000, 1000);
    restOrder(s6, {
      coin: 'BTC',
      side: 'A',
      sz: '1',
      limitPx: '100',
      reduceOnly: false,
      tif: 'Gtc',
      now: 2000,
    });
    const staleTradeMatch = matchOrders(
      s6,
      'BTC',
      {
        bestBid: '99',
        bestAsk: '101',
        lastTradePx: '105',
        time: 2100,
        bookTime: 2100,
        tradeTime: 1500, // stale trade ignored
      },
      null,
      0,
      2100,
    );
    expect(staleTradeMatch.fills).toEqual([]);

    // fillCrossed: SELL with no bestBid (uses lastTradePx), no price at all, reduceOnly partial, non-INSUFFICIENT_MARGIN rethrow
    expect(
      matchOrders(s6, 'BTC', { time: 2100 }, null, 0, 2100).fills,
    ).toEqual([]);
    const sellByTrade = matchOrders(
      s6,
      'BTC',
      { lastTradePx: '101', time: 2100 },
      null,
      0,
      2100,
    );
    expect(sellByTrade.fills).toHaveLength(1);

    // reduceOnly limit where sz < abs(position.size)
    const s7 = initialPaperState(10_000, 1000);
    applyFill(s7, {
      coin: 'BTC',
      side: 'B',
      sz: '3',
      px: '100',
      taker: true,
      builderFee: 0,
      now: 1000,
    });
    restOrder(s7, {
      coin: 'BTC',
      side: 'A',
      sz: '1',
      limitPx: '100',
      reduceOnly: true,
      tif: 'Gtc',
      now: 1001,
    });
    expect(
      matchOrders(s7, 'BTC', { bestBid: '100', time: 1002 }, null, 0, 1002)
        .fills,
    ).toHaveLength(1);
    expect(s7.positions[0].size).toBe('2');

    // Triggered market order: empty book cancels, INSUFFICIENT_MARGIN cancels, UPSTREAM_ERROR rethrows
    const s8 = initialPaperState(100, 1000);
    restOrder(s8, {
      coin: 'BTC',
      side: 'B',
      sz: '1',
      limitPx: '100',
      reduceOnly: false,
      tif: 'Gtc',
      isTrigger: true,
      triggerPx: '100',
      tpsl: 'sl',
      triggerIsMarket: true,
      now: 1000,
    });
    const emptyBookRes = matchOrders(
      s8,
      'BTC',
      { markPx: '100', time: 1001 },
      { bids: [], asks: [] },
      0,
      1001,
    );
    expect(emptyBookRes.cancelledOids).toEqual([1]);

    restOrder(s8, {
      coin: 'BTC',
      side: 'B',
      sz: '50',
      limitPx: '100',
      reduceOnly: false,
      tif: 'Gtc',
      isTrigger: true,
      triggerPx: '100',
      tpsl: 'sl',
      triggerIsMarket: true,
      now: 1000,
    });
    const marginFailRes = matchOrders(
      s8,
      'BTC',
      { markPx: '100', time: 1001 },
      { bids: [], asks: [{ px: '100', sz: '50' }] },
      0,
      1001,
    );
    expect(marginFailRes.cancelledOids).toEqual([2]);

    restOrder(s8, {
      coin: 'BTC',
      side: 'B',
      sz: '1',
      limitPx: '100',
      reduceOnly: false,
      tif: 'Gtc',
      isTrigger: true,
      triggerPx: '100',
      tpsl: 'sl',
      triggerIsMarket: true,
      now: 1000,
    });
    expect(() =>
      matchOrders(
        s8,
        'BTC',
        { markPx: '100', time: 1001 },
        { bids: [], asks: [{ px: '0', sz: '1' }] },
        0,
        1001,
      ),
    ).toThrow(/Invalid paper book level/);

    // fillCrossed rethrows non-INSUFFICIENT_MARGIN error (ETH position missing mark)
    const s9 = initialPaperState(10_000, 1000);
    s9.positions.push({
      coin: 'ETH',
      size: '1',
      entryPx: '100',
      leverage: { type: 'cross', value: 1 },
    });
    restOrder(s9, {
      coin: 'BTC',
      side: 'B',
      sz: '1',
      limitPx: '100',
      reduceOnly: false,
      tif: 'Gtc',
      now: 1000,
    });
    expect(() =>
      matchOrders(s9, 'BTC', { bestAsk: '100', time: 1001 }, null, 0, 1001),
    ).toThrow(/Current paper mark unavailable/);

    // accrueFunding missing rate/mark
    const s10 = initialPaperState(10_000, 1000);
    s10.positions.push({
      coin: 'BTC',
      size: '1',
      entryPx: '100',
      leverage: { type: 'cross', value: 1 },
    });
    expect(() => accrueFunding(s10, {}, { BTC: '100' }, 5000)).toThrow(
      /Funding data unavailable/,
    );

    // liquidate edges: isolated zero-size, isolated missing mark, isolated healthy, short liquidation + orders filter, cross missing mark, cross 2-position reduce both branches
    const sLiq = initialPaperState(10_000, 1000);
    sLiq.positions.push(
      {
        coin: 'ZERO',
        size: '0',
        entryPx: '100',
        leverage: { type: 'isolated', value: 10 },
      },
      {
        coin: 'NOMARK',
        size: '1',
        entryPx: '100',
        leverage: { type: 'isolated', value: 10 },
      },
      {
        coin: 'SAFE',
        size: '1',
        entryPx: '100',
        leverage: { type: 'isolated', value: 2 },
      },
      {
        coin: 'SHORT',
        size: '-10',
        entryPx: '100',
        leverage: { type: 'isolated', value: 10 },
      },
    );
    restOrder(sLiq, {
      coin: 'SHORT',
      side: 'B',
      sz: '1',
      limitPx: '90',
      reduceOnly: false,
      tif: 'Gtc',
      now: 1000,
    });
    const liqTrades = liquidate(
      sLiq,
      { ZERO: '100', SAFE: '100', SHORT: '120' },
      () => 40,
      0,
      2000,
    );
    expect(liqTrades).toHaveLength(1);
    expect(liqTrades[0].side).toBe('B');
    expect(sLiq.orders).toEqual([]);

    // Cross liquidation with missing mark -> hits `: 0n` before accountEquity throws
    const sCrossMiss = initialPaperState(100, 1000);
    sCrossMiss.positions.push({
      coin: 'BTC',
      size: '10',
      entryPx: '100',
      leverage: { type: 'cross', value: 40 },
    });
    expect(() => liquidate(sCrossMiss, {}, () => 40, 0, 2000)).toThrow(
      /Current paper mark unavailable/,
    );

    // Cross liquidation with 2 positions: [small, large] and [large, small]
    for (const [szA, szB] of [
      ['10', '20'],
      ['20', '10'],
    ]) {
      const sTwo = initialPaperState(100, 1000);
      sTwo.positions.push(
        {
          coin: 'BTC',
          size: szA,
          entryPx: '100',
          leverage: { type: 'cross', value: 40 },
        },
        {
          coin: 'ETH',
          size: szB,
          entryPx: '100',
          leverage: { type: 'cross', value: 40 },
        },
      );
      const trades = liquidate(
        sTwo,
        { BTC: '80', ETH: '80' },
        () => 40,
        0,
        2000,
      );
      expect(trades.length).toBeGreaterThanOrEqual(1);
    }
  });
});

describe('paper/services coverage', () => {
  test('paperData assetCtxs inflight dedup, empty ctx fields, mismatch error, and l2Book validation', async () => {
    vi.useFakeTimers();
    const baseTime = 2_000_000_000_000;
    vi.setSystemTime(baseTime);

    let resolveCtx!: (res: Response) => void;
    const ctxPromise = new Promise<Response>((resolve) => {
      resolveCtx = resolve;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(() => ctxPromise),
    );
    const data = paperData();
    const marksP = data.marks();
    const fundingP = data.fundingRates(); // hits ctxInflight dedup
    resolveCtx(
      jsonResponse([
        { universe: [{ name: 'BTC' }, { name: 'EMPTY' }] },
        [{ markPx: '100', funding: '0.0001' }, {}],
      ]),
    );
    expect(await marksP).toEqual({ BTC: '100' });
    expect(await fundingP).toEqual({ BTC: '0.0001' });

    // Expire cache by advancing > 5s, test metadata mismatch
    vi.setSystemTime(baseTime + 10_000);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse([{ universe: [{ name: 'BTC' }] }, []])),
    );
    await expect(data.marks()).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR',
    });

    // l2Book invalid snapshot (stale time)
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({ time: baseTime - 60_000, levels: [[], []] }),
      ),
    );
    await expect(data.book('BTC')).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR',
    });

    // l2Book with nullish level slots [null, null] -> hits ?? []
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({ time: baseTime + 10_000, levels: [null, null] }),
      ),
    );
    expect(await data.book('BTC')).toEqual({ bids: [], asks: [] });
  });

  test('paperAccountState, paperOpenOrders, paperTradingServices, paperExchange, and validateBook edges', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bloxwap-pserv-cov-'));
    try {
      // paperAccountState errors, short absBig, withdrawable=0
      const st = initialPaperState(100, 1000);
      st.positions.push({
        coin: 'BTC',
        size: '-10',
        entryPx: '100',
        leverage: { type: 'cross', value: 10 },
      });
      expect(() => paperAccountState(st, {}, () => 40)).toThrow(
        /Paper mark unavailable/,
      );
      expect(() => paperAccountState(st, { BTC: '0' }, () => 40)).toThrow(
        /Current paper mark unavailable/,
      );
      const underwater = paperAccountState(st, { BTC: '120' }, () => 40);
      expect(underwater.withdrawable).toBe('0');

      // paperOpenOrders: normal order with cloid + stop-loss limit trigger
      restOrder(st, {
        coin: 'BTC',
        side: 'B',
        sz: '1',
        limitPx: '90',
        reduceOnly: false,
        tif: 'Gtc',
        cloid: CLOID_1,
        now: 1000,
      });
      restOrder(st, {
        coin: 'BTC',
        side: 'A',
        sz: '1',
        limitPx: '80',
        reduceOnly: true,
        tif: 'Gtc',
        isTrigger: true,
        triggerPx: '85',
        tpsl: 'sl',
        triggerIsMarket: false,
        now: 1001,
      });
      const open = paperOpenOrders(st);
      expect(open[0].cloid).toBe(CLOID_1);
      expect(open[1].orderType).toBe('Stop Loss Limit');

      // validateBook unordered bids & asks
      expect(() =>
        validateBook({
          bids: [
            { px: '99', sz: '1' },
            { px: '100', sz: '1' },
          ],
          asks: [],
        }),
      ).toThrow(/Invalid or unordered paper book/);
      expect(() =>
        validateBook({
          bids: [],
          asks: [
            { px: '101', sz: '1' },
            { px: '100', sz: '1' },
          ],
        }),
      ).toThrow(/Invalid or unordered paper book/);

      // paperTradingServices: assetLeverage & riskSnapshot with rolloverDay
      const store = new PaperStore(join(dir, 'paper'));
      await store.reset(10_000);
      await store.update((s) => {
        s.dayStartAt = 0; // force rolloverDay
      });
      const book: PaperBook = {
        bids: [{ px: '99', sz: '5' }],
        asks: [{ px: '100', sz: '5' }],
      };
      let failBookWithString = false;
      const mockData: PaperData = {
        book: async () => {
          if (failBookWithString) throw 'raw-string-error';
          return book;
        },
        marks: async () => ({ BTC: '100' }),
        fundingRates: async () => ({ BTC: '0' }),
        mids: async () => ({ BTC: '100' }),
        coinOfAsset: async (a) => {
          if (a === 99) throw 'raw-asset-error';
          return 'BTC';
        },
        maxLeverageOf: async () => 40,
      };
      const cfg = migrate({ mode: 'paper' });
      const services = paperTradingServices(cfg, store, mockData);
      expect(await services.assetLeverage('BTC')).toBe(1);
      const snap1 = await services.riskSnapshot!('BTC', true);
      expect(snap1.dailyLoss).toBe('0');
      // Call again same day (dayStartAt >= midnight)
      const snap2 = await services.riskSnapshot!('BTC', true);
      expect(snap2.dailyLoss).toBe('0');

      const ex = paperExchange(cfg, store, mockData);

      // Trigger order immediately triggered & canceled with 0 fills (reduceOnly on flat account)
      const trigCancel = (await ex.order({
        orders: [
          {
            a: 0,
            b: false,
            p: '99',
            s: '1',
            r: true,
            t: { trigger: { isMarket: true, triggerPx: '105', tpsl: 'sl' } },
          },
        ],
      })) as { response: { data: { statuses: unknown[] } } };
      expect(trigCancel.response.data.statuses[0]).toEqual({
        filled: { oid: 1, totalSz: '0', avgPx: '0', status: 'canceled' },
      });

      // reduceOnly IOC on flat account -> exhausted & canceled with avgPx '0'
      const roFlat = (await ex.order({
        orders: [
          {
            a: 0,
            b: false,
            p: '99',
            s: '1',
            r: true,
            t: { limit: { tif: 'Ioc' } },
          },
        ],
      })) as { response: { data: { statuses: unknown[] } } };
      expect(roFlat.response.data.statuses[0]).toEqual({
        filled: { oid: 2, totalSz: '0', avgPx: '0', status: 'canceled' },
      });

      // Open long 1, then reduceOnly buy (same direction) -> exhausted branch
      await ex.order({
        orders: [
          {
            a: 0,
            b: true,
            p: '100',
            s: '1',
            r: false,
            t: { limit: { tif: 'Ioc' } },
          },
        ],
      });
      const roSameDir = (await ex.order({
        orders: [
          {
            a: 0,
            b: true,
            p: '100',
            s: '1',
            r: true,
            t: { limit: { tif: 'Gtc' } },
          },
        ],
      })) as { response: { data: { statuses: unknown[] } } };
      expect(roSameDir.response.data.statuses[0]).toEqual({
        filled: { oid: 4, totalSz: '0', avgPx: '0', status: 'canceled' },
      });

      // Multi-order batch catching Error AND non-Error string
      const batchErr = (await ex.order({
        orders: [
          {
            a: 0,
            b: true,
            p: '100',
            s: '1',
            r: false,
            t: { limit: { tif: 'Alo' } }, // crosses -> Error
          },
          {
            a: 99,
            b: true,
            p: '90',
            s: '1',
            r: false,
            t: { limit: { tif: 'Gtc' } }, // coinOfAsset throws string
          },
        ],
      })) as { response: { data: { statuses: { error?: string }[] } } };
      expect(batchErr.response.data.statuses[0].error).toMatch(/Post-only/);
      expect(batchErr.response.data.statuses[1].error).toBe('raw-asset-error');

      // Empty cancel & empty cancelByCloid & missing cancelByCloid
      expect(await ex.cancel({ cancels: [] })).toMatchObject({
        response: { data: { statuses: [] } },
      });
      expect(await ex.cancelByCloid({ cloids: [] })).toMatchObject({
        response: { data: { statuses: [] } },
      });
      const missingCloid = (await ex.cancelByCloid({
        cloids: [{ a: 0, c: CLOID_2 }],
      })) as { response: { data: { statuses: { error?: string }[] } } };
      expect(missingCloid.response.data.statuses[0].error).toMatch(/not found/);

      // Rest an order with cloid, then batchModify by cloid string, plus Error and non-Error catches
      await ex.order({
        orders: [
          {
            a: 0,
            b: true,
            p: '90',
            s: '1',
            r: false,
            t: { limit: { tif: 'Gtc' } },
            c: CLOID_1,
          },
        ],
      });
      const modByCloid = (await ex.batchModify({
        modifies: [
          {
            oid: CLOID_1,
            order: {
              a: 0,
              b: true,
              p: '91',
              s: '1',
              r: false,
              t: { limit: { tif: 'Gtc' } },
            },
          },
          {
            oid: CLOID_1,
            order: {
              a: 0,
              b: true,
              p: '100',
              s: '1',
              r: false,
              t: { limit: { tif: 'Alo' } }, // throws Error
            },
          },
        ],
      })) as { response: { data: { statuses: unknown[] } } };
      expect(modByCloid.response.data.statuses[0]).toEqual({
        status: 'modified',
      });
      expect(
        (modByCloid.response.data.statuses[1] as { error?: string }).error,
      ).toMatch(/Post-only/);

      failBookWithString = true;
      const modStringErr = (await ex.batchModify({
        modifies: [
          {
            oid: CLOID_1,
            order: {
              a: 0,
              b: true,
              p: '92',
              s: '1',
              r: false,
              t: { limit: { tif: 'Gtc' } },
            },
          },
        ],
      })) as { response: { data: { statuses: { error?: string }[] } } };
      expect(modStringErr.response.data.statuses[0].error).toBe(
        'raw-string-error',
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('paper/engine coverage', () => {
  interface EngineListener {
    type: string;
    coin: string;
    listener: (data: unknown) => void;
  }

  function createFakeBackend() {
    const listeners: EngineListener[] = [];
    const stateListeners: ((state: string) => void)[] = [];
    return {
      listeners,
      emitState: (state: string) => {
        for (const fn of stateListeners) fn(state);
      },
      push: (type: string, coin: string, data: unknown) => {
        for (const entry of [...listeners])
          if (entry.type === type && entry.coin === coin) entry.listener(data);
      },
      backend: {
        subscribe: async (
          type: string,
          params: Record<string, unknown>,
          listener: (data: unknown) => void,
        ) => {
          const entry = { type, coin: params.coin as string, listener };
          listeners.push(entry);
          return {
            unsubscribe: async () => {
              const idx = listeners.indexOf(entry);
              if (idx >= 0) listeners.splice(idx, 1);
            },
          };
        },
        onState: (listener: (state: string) => void) => {
          stateListeners.push(listener);
        },
        close: async () => {},
      },
    };
  }

  test('covers onState reconnect, debounce timer flush, trigger pre-checks, book deltas, bbo, stale messages, and error paths', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bloxwap-eng-cov-'));
    let currentMarks: Record<string, string> = { BTC: '100', ETH: '50' };
    const runner = new Runner(
      migrate({ mode: 'paper', allowedMarkets: ['BTC'] }),
      dir,
    );
    const store = new PaperStore(join(dir, 'paper'));
    await store.reset(10_000);
    const fb = createFakeBackend();
    const emitted: { type: string; data: unknown }[] = [];
    const mockData: PaperData = {
      book: async () => ({ bids: [], asks: [] }),
      marks: async () => currentMarks,
      fundingRates: async () => ({ BTC: '0', ETH: '0' }),
      mids: async () => currentMarks,
      coinOfAsset: async () => 'BTC',
      maxLeverageOf: async () => 40,
    };
    const engine = new PaperEngine(
      runner,
      store,
      fb.backend,
      async (type, data) => {
        emitted.push({ type, data });
      },
      mockData,
      0,
      1, // short debounce timer
    );
    try {
      await engine.start();
      await engine.flush();

      // onState: disconnect -> clear books, then connected -> reconnect emits runner_state
      fb.emitState('disconnected');
      expect(engine.state).toBe('disconnected');
      fb.emitState('connected');
      await engine.flush();
      expect(engine.state).toBe('connected');
      expect(
        emitted.some(
          (e) =>
            e.type === 'runner_state' &&
            (e.data as { wsState?: string }).wsState === 'connected',
        ),
      ).toBe(true);

      // Debounce timer: 2 non-matching book messages with no orders (canAnyOrderMatch returns false), wait for timer to flush
      const t0 = Date.now();
      const origUpdate = store.update.bind(store);
      let resolveFlushed!: () => void;
      const flushed = new Promise<void>((r) => (resolveFlushed = r));
      const updateSpy = vi
        .spyOn(store, 'update')
        .mockImplementation(async (fn) => {
          try {
            return await origUpdate(fn);
          } finally {
            resolveFlushed();
          }
        });
      try {
        fb.push('l2Book', 'BTC', {
          coin: 'BTC',
          time: t0,
          levels: [[], []],
        });
        fb.push('l2Book', 'BTC', {
          coin: 'BTC',
          time: t0 + 1,
          levels: [], // covers levels[0] ?? [] and levels[1] ?? []
        });
        await flushed;
      } finally {
        updateSpy.mockRestore();
      }
      await engine.flush();

      // Stale / invalid messages: wrong coin, missing time, stale time, older time, bad bbo, null bbo, non-array levels, empty trades object, stale/wrong-coin trade
      fb.push('trades', 'BTC', {}); // missing .trades -> [] and freshTrades empty
      fb.push('trades', 'BTC', [
        { coin: 'ETH', px: '100', side: 'B', time: Date.now() },
        { coin: 'BTC', px: '100', side: 'B', time: 1 }, // stale
      ]);
      fb.push('l2Book', 'BTC', { coin: 'ETH', time: Date.now(), levels: [[], []] });
      fb.push('l2Book', 'BTC', { coin: 'BTC', levels: [[], []] }); // missing time
      fb.push('l2Book', 'BTC', { coin: 'BTC', time: 1, levels: [[], []] }); // stale
      fb.push('l2Book', 'BTC', { coin: 'BTC', time: t0, levels: [[], []] }); // older than t0+1
      fb.push('bbo', 'BTC', { coin: 'BTC', time: Date.now(), bbo: 'bad' });
      fb.push('bbo', 'BTC', { coin: 'BTC', time: Date.now(), bbo: [null, null] });
      fb.push('l2Book', 'BTC', {
        coin: 'BTC',
        time: Date.now(),
        levels: 'not-array',
      });
      await engine.flush();

      // Unordered bids & asks in buildSide + invalid delta price -> caught by enqueue -> emits 'error'
      fb.push('l2Book', 'BTC', {
        coin: 'BTC',
        time: Date.now(),
        levels: [
          [
            { px: '98', sz: '1' },
            { px: '99', sz: '1' },
          ],
          [],
        ],
      });
      fb.push('l2Book', 'BTC', {
        coin: 'BTC',
        time: Date.now(),
        levels: [
          [],
          [
            { px: '102', sz: '1' },
            { px: '101', sz: '1' },
          ],
        ],
      });
      await engine.flush();
      expect(emitted.some((e) => e.type === 'error')).toBe(true);

      // Incremental book deltas: start from cleared book (after disconnect), test asks & bids binary search, update, delete, missing delete, empty delta levels, invalid delta price
      fb.emitState('disconnected');
      fb.push('l2Book', 'BTC', {
        coin: 'BTC',
        side: 'A',
        time: Date.now(),
        levels: [], // message.levels[0] ?? []
      });
      fb.push('l2Book', 'BTC', {
        coin: 'BTC',
        side: 'A',
        time: Date.now(),
        levels: [
          [
            { px: '101', sz: '2' },
            { px: '103', sz: '2' }, // prices[mid] < px -> lo = mid + 1
            { px: '102', sz: '2' }, // hi = mid
            { px: '102', sz: '5' }, // update existing
            { px: '102', sz: '0' }, // delete existing
            { px: '109', sz: '0' }, // delete missing -> sz === 0n false branch
          ],
        ],
      });
      fb.push('l2Book', 'BTC', {
        coin: 'BTC',
        side: 'B',
        time: Date.now(),
        levels: [
          [
            { px: '99', sz: '2' },
            { px: '97', sz: '2' }, // isBid: prices[mid] > px -> lo = mid + 1
            { px: '98', sz: '2' },
            { px: '98', sz: '0' }, // delete existing bid
          ],
        ],
      });
      fb.push('l2Book', 'BTC', {
        coin: 'BTC',
        side: 'B',
        time: Date.now(),
        levels: [[{ px: '0', sz: '1' }]], // invalid delta px <= 0
      });
      await engine.flush();

      // Trigger pre-checks in canAnyOrderMatch: all 4 (tp/sl) x (A/B) with trades and with mark/book + non-trigger SELL order with trades + multiple orders on same coin
      await store.update((state) => {
        // 2+ orders on same coin covers cacheState !list false branch
        restOrder(state, {
          coin: 'BTC',
          side: 'A',
          sz: '0.1',
          limitPx: '200',
          reduceOnly: false,
          tif: 'Gtc',
          isTrigger: true,
          triggerPx: '200',
          tpsl: 'tp',
          triggerIsMarket: false,
          now: 1,
        });
        restOrder(state, {
          coin: 'BTC',
          side: 'B',
          sz: '0.1',
          limitPx: '50',
          reduceOnly: false,
          tif: 'Gtc',
          isTrigger: true,
          triggerPx: '50',
          tpsl: 'tp',
          triggerIsMarket: false,
          now: 1,
        });
        restOrder(state, {
          coin: 'BTC',
          side: 'A',
          sz: '0.1',
          limitPx: '50',
          reduceOnly: false,
          tif: 'Gtc',
          isTrigger: true,
          triggerPx: '50',
          tpsl: 'sl',
          triggerIsMarket: false,
          now: 1,
        });
        restOrder(state, {
          coin: 'BTC',
          side: 'B',
          sz: '0.1',
          limitPx: '200',
          reduceOnly: false,
          tif: 'Gtc',
          isTrigger: true,
          triggerPx: '200',
          tpsl: 'sl',
          triggerIsMarket: false,
          now: 1,
        });
        // Non-trigger SELL limit at 150
        restOrder(state, {
          coin: 'BTC',
          side: 'A',
          sz: '0.1',
          limitPx: '150',
          reduceOnly: false,
          tif: 'Gtc',
          now: 1,
        });
      });

      // Missing mark + book update (mark === undefined branch in canAnyOrderMatch)
      currentMarks = {};
      fb.push('l2Book', 'BTC', {
        coin: 'BTC',
        time: Date.now(),
        levels: [[{ px: '99', sz: '1' }], [{ px: '101', sz: '1' }]],
      });
      await engine.flush();

      // Trade that misses all triggers and misses SELL limit 150 (covers B24[1], B35[1], B37[1])
      currentMarks = { BTC: '100' };
      fb.push('trades', 'BTC', [
        { coin: 'BTC', px: '100', side: 'B', time: Date.now() },
      ]);
      await engine.flush();

      // Trade that hits SELL limit 150 (covers B37[1] true)
      fb.push('trades', 'BTC', [
        { coin: 'BTC', px: '150', side: 'B', time: Date.now() },
      ]);
      await engine.flush();

      // Book message with mark=100 that misses all triggers (bookTime >= placedAt, hitsTrigger false)
      fb.push('l2Book', 'BTC', {
        coin: 'BTC',
        time: Date.now(),
        levels: [[{ px: '99', sz: '1' }], [{ px: '101', sz: '1' }]],
      });
      await engine.flush();

      // Book message with future placedAt trigger so bookTime < order.placedAt
      await store.update((state) => {
        state.orders = [];
        restOrder(state, {
          coin: 'BTC',
          side: 'A',
          sz: '0.1',
          limitPx: '100',
          reduceOnly: false,
          tif: 'Gtc',
          isTrigger: true,
          triggerPx: '100',
          tpsl: 'tp',
          triggerIsMarket: false,
          now: Date.now() + 60_000,
        });
      });
      fb.push('l2Book', 'BTC', {
        coin: 'BTC',
        time: Date.now(),
        levels: [[{ px: '99', sz: '1' }], [{ px: '101', sz: '1' }]],
      });
      fb.push('trades', 'BTC', [
        { coin: 'BTC', px: '100', side: 'B', time: Date.now() },
      ]);
      await engine.flush();

      // Book message where mark hits trigger -> canAnyOrderMatch returns true (L238)
      await store.update((state) => {
        state.orders[0].placedAt = 1;
      });
      currentMarks = { BTC: '105' };
      fb.push('l2Book', 'BTC', {
        coin: 'BTC',
        time: Date.now(),
        levels: [[{ px: '104', sz: '1' }], [{ px: '106', sz: '1' }]],
      });
      await engine.flush();

      // Trade hits trigger -> canAnyOrderMatch returns true (L235)
      await store.update((state) => {
        state.orders = [];
        restOrder(state, {
          coin: 'BTC',
          side: 'B',
          sz: '0.1',
          limitPx: '200',
          reduceOnly: false,
          tif: 'Gtc',
          isTrigger: true,
          triggerPx: '200',
          tpsl: 'sl',
          triggerIsMarket: false,
          now: 1,
        });
      });
      fb.push('trades', 'BTC', [
        { coin: 'BTC', px: '200', side: 'B', time: Date.now() },
      ]);
      await engine.flush();

      // stateFingerprint ENOENT ('missing'): delete state.json then trigger match
      await unlink(store.statePath);
      fb.push('l2Book', 'BTC', {
        coin: 'BTC',
        time: Date.now(),
        levels: [[{ px: '100', sz: '1' }], [{ px: '101', sz: '1' }]],
      });
      await engine.flush();

      // fresh(bookTime) true while books.get(coin) is undefined (after unsubscribe deleted books but kept bookTimes)
      await store.update((state) => {
        restOrder(state, {
          coin: 'ETH',
          side: 'B',
          sz: '1',
          limitPx: '10',
          reduceOnly: false,
          tif: 'Gtc',
          now: 1,
        });
      });
      await engine.refreshSubscriptions();
      fb.push('l2Book', 'ETH', {
        coin: 'ETH',
        time: Date.now(),
        levels: [[{ px: '49', sz: '1' }], [{ px: '51', sz: '1' }]],
      });
      await engine.flush();
      await store.update((state) => {
        state.orders = [];
      });
      await engine.refreshSubscriptions(); // deletes books.get('ETH'), keeps bookTimes.get('ETH')
      await store.update((state) => {
        restOrder(state, {
          coin: 'ETH',
          side: 'B',
          sz: '1',
          limitPx: '10',
          reduceOnly: false,
          tif: 'Gtc',
          now: 1,
        });
      });
      await engine.refreshSubscriptions();
      fb.push('trades', 'ETH', [
        { coin: 'ETH', px: '50', side: 'B', time: Date.now() },
      ]);
      await engine.flush();

      // Keep a saved subscription listener and state listener, shut down, then fire both (covers this.stopped guards)
      const savedListener = fb.listeners[0].listener;
      await runner.shutdown();
      fb.emitState('disconnected');
      savedListener({ coin: 'BTC', time: Date.now(), levels: [[], []] });
    } finally {
      await runner.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('covers setInterval periodic tick, stop() queue/flushPendingMarket catch paths, and stateFingerprint non-ENOENT error', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bloxwap-eng-timers-'));
    try {
      // 1. Periodic setInterval tick with fake timers
      vi.useFakeTimers();
      const runner1 = new Runner(
        migrate({ mode: 'paper', allowedMarkets: ['BTC'] }),
        join(dir, 'r1'),
      );
      const store1 = new PaperStore(join(dir, 'p1'));
      await store1.reset(10_000);
      const fb1 = createFakeBackend();
      let ticks = 0;
      const engine1 = new PaperEngine(
        runner1,
        store1,
        fb1.backend,
        async (type) => {
          if (type === 'runner_state') ticks++;
        },
        {
          book: async () => ({ bids: [], asks: [] }),
          marks: async () => ({ BTC: '100' }),
          fundingRates: async () => ({ BTC: '0' }),
          mids: async () => ({ BTC: '100' }),
          coinOfAsset: async () => 'BTC',
          maxLeverageOf: async () => 40,
        },
      );
      await engine1.start();
      await vi.advanceTimersByTimeAsync(30_000);
      await engine1.flush();
      expect(ticks).toBeGreaterThanOrEqual(2);
      await runner1.shutdown();
      vi.useRealTimers();

      // 2. stop() catching rejected queue (emit throws) AND rejected flushPendingMarket (corrupt state.json)
      const runner2 = new Runner(
        migrate({ mode: 'paper', allowedMarkets: ['BTC'] }),
        join(dir, 'r2'),
      );
      const store2 = new PaperStore(join(dir, 'p2'));
      await store2.reset(10_000);
      const fb2 = createFakeBackend();
      let failEmit = false;
      const engine2 = new PaperEngine(
        runner2,
        store2,
        fb2.backend,
        async (type) => {
          if (failEmit && type === 'error') throw new Error('emit-failed');
        },
        {
          book: async () => ({ bids: [], asks: [] }),
          marks: async () => ({ BTC: '100' }),
          fundingRates: async () => ({ BTC: '0' }),
          mids: async () => ({ BTC: '100' }),
          coinOfAsset: async () => 'BTC',
          maxLeverageOf: async () => 40,
        },
        0,
        60_000, // keep pendingMarket buffered until stop()
      );
      await engine2.start();
      await engine2.flush();
      // Schedule a pendingMarket entry
      let resolveScheduled!: () => void;
      const scheduled = new Promise<void>((r) => (resolveScheduled = r));
      const origSetTimeout = globalThis.setTimeout;
      const timeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
        fn: (...args: unknown[]) => void,
        ms?: number,
        ...args: unknown[]
      ) => {
        if (ms === 60_000) resolveScheduled();
        return origSetTimeout(fn, ms, ...args);
      }) as typeof globalThis.setTimeout);
      try {
        fb2.push('l2Book', 'BTC', {
          coin: 'BTC',
          time: Date.now(),
          levels: [[], []],
        });
        await scheduled;
      } finally {
        timeoutSpy.mockRestore();
      }
      // Corrupt state.json so flushPendingMarket() fails during stop()
      await writeFile(store2.statePath, '{corrupt');
      // Also push an invalid book while emit('error') rejects so this.queue rejects during stop()
      failEmit = true;
      fb2.push('l2Book', 'BTC', {
        coin: 'BTC',
        time: Date.now(),
        levels: [[{ px: '0', sz: '1' }], []],
      });
      await runner2.shutdown();

      // 3. stateFingerprint non-ENOENT error (ENOTDIR via file replacing store dir)
      const errs: unknown[] = [];
      const runner4 = new Runner(
        migrate({ mode: 'paper', allowedMarkets: ['BTC'] }),
        join(dir, 'r4'),
      );
      const p4Dir = join(dir, 'p4');
      const store4 = new PaperStore(p4Dir);
      await store4.reset(10_000);
      const fb4 = createFakeBackend();
      const engine4 = new PaperEngine(
        runner4,
        store4,
        fb4.backend,
        async (type, data) => {
          if (type === 'error') errs.push(data);
        },
        {
          book: async () => ({ bids: [], asks: [] }),
          marks: async () => ({ BTC: '100' }),
          fundingRates: async () => ({ BTC: '0' }),
          mids: async () => ({ BTC: '100' }),
          coinOfAsset: async () => 'BTC',
          maxLeverageOf: async () => 40,
        },
      );
      await engine4.start();
      await engine4.flush();
      // Replace p4 directory with a regular file -> stat(p4/state.json) throws ENOTDIR!
      await rm(p4Dir, { recursive: true, force: true });
      await writeFile(p4Dir, 'blocking-file');
      fb4.push('l2Book', 'BTC', {
        coin: 'BTC',
        time: Date.now(),
        levels: [[], []],
      });
      await engine4.flush();
      expect(errs.length).toBeGreaterThanOrEqual(1);
      await runner4.shutdown();
    } finally {
      vi.useRealTimers();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
