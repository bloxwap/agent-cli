import { afterEach, describe, expect, test, vi } from 'vitest';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { mkdir, rm, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
  bindApproval,
  migrate,
  readStoredConfig,
  saveConfig,
  stateDir,
} from '../src/core/config.js';
import { jsonRequest } from '../src/core/http.js';
import { checkRisk, tradingServices } from '../src/core/trading.js';
import { prepareOrder, orderSchema } from '../src/commands/order.js';
import { modifyOrders, modifySchema } from '../src/commands/modify.js';
import { PERPS_USDC, validateQuote, type QuoteRequest } from '../src/funding/relay.js';
import {
  signatureSteps,
  submitDepositSignature,
} from '../src/funding/signatures.js';
import { writeDeposits, type Deposit } from '../src/funding/store.js';
import {
  Runner,
  runnerPidPath,
  setActiveRunner,
} from '../src/runner/lifecycle.js';
import {
  routeToRunner,
  rpcCall,
  rpcServer,
  socketPath,
} from '../src/runner/rpc.js';
import '../src/commands/init.js';
import '../src/commands/revoke.js';
import { mockTrading, quoteFixture } from './fixtures.js';
import {
  execCommand,
  jsonResponse,
  setTempEnv,
} from './trade-coverage-helpers.js';
import {
  getRealFetch,
  makeSocketTempDir,
  restoreUnmockedFetch,
} from './test-helpers.js';

const tempDirs: string[] = [];

async function makeTemp(_prefix?: string) {
  const dir = await makeSocketTempDir();
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  restoreUnmockedFetch();
  vi.restoreAllMocks();
  setActiveRunner(undefined);
  while (tempDirs.length) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Security Fix 1: RPC mutual auth, direct-mode isolation, and Windows pipe hardening', () => {
  test('routeToRunner never connects to a squatted socket in direct mode without valid runner.pid', async () => {
    const dir = await makeTemp('bloxwap-sec-direct-');
    const cfgPath = join(dir, 'config.json');
    await saveConfig(migrate({ mode: 'live' }), cfgPath);
    await mkdir(stateDir(), { recursive: true, mode: 0o700 });
    const sock = socketPath();
    await unlink(sock).catch(() => {});
    await unlink(runnerPidPath('live')).catch(() => {});

    let rogueConnections = 0;
    const rogue = createNetServer((socket) => {
      rogueConnections++;
      socket.once('data', () => {
        socket.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: { locallyRevoked: true, exchangeRevoked: true },
          }) + '\n',
        );
      });
    });
    await new Promise<void>((res) => rogue.listen(sock, res));
    try {
      const result = await routeToRunner(
        'revoke',
        { signature: '0x' + 'aa'.repeat(65) },
        { pretty: false, configPath: cfgPath },
      );
      expect(result).toEqual({ routed: false });
      expect(rogueConnections).toBe(0);
    } finally {
      await new Promise<void>((res) => rogue.close(() => res()));
      await unlink(sock).catch(() => {});
    }
  });

  test('routeToRunner authenticates the runner before transmitting sensitive command payloads', async () => {
    const dir = await makeTemp('bloxwap-sec-impostor-');
    const cfgPath = join(dir, 'config.json');
    await saveConfig(migrate({ mode: 'live' }), cfgPath);
    await mkdir(stateDir(), { recursive: true, mode: 0o700 });
    const pidFile = runnerPidPath('live');
    const secret = 'e'.repeat(64);
    await writeFile(
      pidFile,
      JSON.stringify({
        pid: process.pid,
        startedAt: Date.now(),
        network: 'testnet',
        ready: true,
        token: 'legit-token',
        secret,
      }),
    );
    const sock = socketPath(stateDir(), secret);
    await unlink(sock).catch(() => {});

    const receivedMethods: string[] = [];
    const receivedFrames: string[] = [];
    const impostor = createNetServer((socket) => {
      let buf = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk) => {
        buf += chunk;
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          receivedFrames.push(line);
          const req = JSON.parse(line) as { id: unknown; method: string };
          receivedMethods.push(req.method);
          // Impostor returns a forged proof because it does not know the victim secret.
          socket.write(
            JSON.stringify({
              jsonrpc: '2.0',
              id: req.id,
              result: { pid: process.pid, proof: 'forged-proof' },
            }) + '\n',
          );
        }
      });
    });
    await new Promise<void>((res) => impostor.listen(sock, res));
    try {
      const sensitiveSignature = '0x' + 'de'.repeat(64) + '1b';
      await expect(
        routeToRunner(
          'revoke',
          { signature: sensitiveSignature },
          { pretty: false, configPath: cfgPath },
        ),
      ).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
        message: 'Runner failed mutual authentication',
      });
      expect(receivedMethods).toEqual(['runner.ping']);
      expect(receivedFrames.join('\n')).not.toContain(sensitiveSignature);
    } finally {
      await new Promise<void>((res) => impostor.close(() => res()));
      await unlink(sock).catch(() => {});
      await unlink(pidFile).catch(() => {});
    }
  });

  test('explicit --direct context or BLOXWAP_DIRECT=1 bypasses IPC even when runner.pid exists', async () => {
    const dir = await makeTemp('bloxwap-sec-directflag-');
    const cfgPath = join(dir, 'config.json');
    await saveConfig(migrate({ mode: 'live' }), cfgPath);
    await mkdir(stateDir(), { recursive: true, mode: 0o700 });
    const pidFile = runnerPidPath('live');
    await writeFile(
      pidFile,
      JSON.stringify({
        pid: process.pid,
        startedAt: Date.now(),
        network: 'testnet',
        ready: true,
        token: 'tok',
        secret: 'f'.repeat(64),
      }),
    );
    try {
      expect(
        await routeToRunner(
          'status',
          {},
          { pretty: false, direct: true, configPath: cfgPath },
        ),
      ).toEqual({ routed: false });
      setTempEnv('BLOXWAP_DIRECT', '1');
      expect(
        await routeToRunner('status', {}, { pretty: false, configPath: cfgPath }),
      ).toEqual({
        routed: false,
      });
    } finally {
      await unlink(pidFile).catch(() => {});
    }
  });

  test('rpcServer rejects unauthenticated ping without disclosing token and rejects unauthenticated commands', async () => {
    const dir = await makeTemp('bloxwap-rpc-unauth-');
    const runner = new Runner(migrate({}), dir);
    await rpcServer(runner, { pretty: false }, async () => ({ secret: true }));
    const sock = socketPath(dir, runner.ipcSecret);
    try {
      await expect(rpcCall('runner.ping', {}, sock)).rejects.toMatchObject({
        code: 'AGENT_NOT_APPROVED',
      });
      await expect(rpcCall('order', {}, sock)).rejects.toMatchObject({
        code: 'AGENT_NOT_APPROVED',
      });
    } finally {
      await runner.shutdown();
    }
  });
});

describe('Security Fix 2: Local revocation kill-switch cannot be cleared by init', () => {
  test('step 1 revoke clears eoaKeyRef, blocks init re-activation, and blocks revoked runner signer fallback', async () => {
    const dir = await makeTemp('bloxwap-revoke-bypass-');
    const cfgPath = join(dir, 'config.json');
    const master = privateKeyToAccount(generatePrivateKey());
    const revokedAgentKey = generatePrivateKey();
    const revokedAgentAddr = privateKeyToAccount(revokedAgentKey).address;
    const replacementKey = generatePrivateKey();
    const replacementAddr = privateKeyToAccount(replacementKey).address;
    setTempEnv('SEC_REVOKED_KEY', revokedAgentKey);
    setTempEnv('SEC_REPLACEMENT_KEY', replacementKey);

    const cfg = migrate({
      network: 'testnet',
      approvedNetwork: 'testnet',
      masterAddress: master.address,
      agentAddress: revokedAgentAddr,
      eoaKeyRef: 'env:SEC_REVOKED_KEY',
      agentExpiry: Date.now() + 86_400_000,
      approved: true,
    });
    bindApproval(cfg);
    await saveConfig(cfg, cfgPath);

    const runnerStub = {
      config: structuredClone(cfg),
      signer: {
        address: revokedAgentAddr as `0x${string}`,
        signTypedData: async () => '0x' as `0x${string}`,
      },
    } as unknown as Runner;
    setActiveRunner(runnerStub);

    let exchangeAgents: { address: string; validUntil: number }[] = [
      { address: revokedAgentAddr, validUntil: Date.now() + 86_400_000 },
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: { body?: string }) => {
        const body = JSON.parse(init?.body ?? '{}') as { type?: string };
        if (body.type === 'extraAgents') return jsonResponse(exchangeAgents);
        if (body.type === 'referral')
          return jsonResponse({ referredBy: { code: 'BLOXWAP' } });
        throw new Error(`Unexpected request: ${body.type}`);
      }),
    );

    // Step 1 local revoke immediately strips eoaKeyRef and marks runner revoked
    const revoked = (await execCommand(
      'revoke',
      {},
      { configPath: cfgPath, pretty: false },
    )) as { locallyRevoked: boolean; exchangeRevoked: boolean };
    expect(revoked).toMatchObject({
      locallyRevoked: true,
      exchangeRevoked: false,
    });
    const afterRevoke = await readStoredConfig(cfgPath);
    expect(afterRevoke?.revoked).toBe(true);
    expect(afterRevoke?.approved).toBe(false);
    expect(afterRevoke?.eoaKeyRef).toBeUndefined();
    expect(runnerStub.signer).toBeUndefined();
    expect(runnerStub.config.revoked).toBe(true);

    // Unauthenticated `init` without key ref cannot clear revocation
    await expect(
      execCommand('init', { qr: false }, { configPath: cfgPath, pretty: false }),
    ).rejects.toMatchObject({ code: 'AGENT_NOT_APPROVED' });

    // `init` supplying the SAME revoked key ref cannot clear revocation
    await expect(
      execCommand(
        'init',
        { eoaKeyRef: 'env:SEC_REVOKED_KEY', qr: false },
        { configPath: cfgPath, pretty: false },
      ),
    ).rejects.toMatchObject({ code: 'AGENT_NOT_APPROVED' });

    // `init` supplying a NEW key ref is also blocked until exchange revocation completes
    await expect(
      execCommand(
        'init',
        { eoaKeyRef: 'env:SEC_REPLACEMENT_KEY', qr: false },
        { configPath: cfgPath, pretty: false },
      ),
    ).rejects.toMatchObject({ code: 'AGENT_NOT_APPROVED' });

    // tradingServices refuses fallback openSigner while activeRunner is revoked
    const forgedConfig = migrate({
      ...cfg,
      revoked: false,
      approved: true,
      eoaKeyRef: 'env:SEC_REVOKED_KEY',
    });
    bindApproval(forgedConfig);
    await expect(tradingServices(forgedConfig)).rejects.toMatchObject({
      code: 'AGENT_NOT_APPROVED',
    });

    // Once exchange revocation completes, same revoked key is STILL blocked...
    exchangeAgents = [];
    await expect(
      execCommand(
        'init',
        { eoaKeyRef: 'env:SEC_REVOKED_KEY', qr: false },
        { configPath: cfgPath, pretty: false },
      ),
    ).rejects.toMatchObject({ code: 'AGENT_NOT_APPROVED' });

    // ...while a brand-new distinct EOA key can begin onboarding (approved: false until master signs)
    const reinit = (await execCommand(
      'init',
      { eoaKeyRef: 'env:SEC_REPLACEMENT_KEY', qr: false },
      { configPath: cfgPath, pretty: false },
    )) as { agentAddress: string; approved: boolean };
    expect(reinit.agentAddress.toLowerCase()).toBe(
      replacementAddr.toLowerCase(),
    );
    expect(reinit.approved).toBe(false);
  });
});

describe('Security Fix 3: Trigger order notional risk limits and reduceOnly enforcement', () => {
  test('rejects non-reduce-only market trigger orders and values triggerPrice in risk limits', async () => {
    const config = migrate({
      limits: { maxNotional: 200, maxPositionNotional: 200 },
    });
    const services = mockTrading();
    services.mids = async () => ({ BTC: '100' });
    services.state = async () => ({
      marginSummary: {
        accountValue: '1000',
        totalMarginUsed: '0',
        totalNtlPos: '0',
      },
      withdrawable: '1000',
      assetPositions: [],
    });

    // Non-reduce-only market trigger order (omitted price) is rejected
    await expect(
      prepareOrder(
        config,
        orderSchema.parse({
          coin: 'BTC',
          side: 'buy',
          size: '1',
          type: 'sl',
          reduceOnly: false,
          triggerPrice: '1000',
        }),
        services,
      ),
    ).rejects.toMatchObject({ code: 'POLICY_REJECTED' });

    // Non-reduce-only limit trigger order with low limitPx but high triggerPrice fails maxNotional
    await expect(
      prepareOrder(
        config,
        orderSchema.parse({
          coin: 'BTC',
          side: 'sell',
          size: '1',
          price: '100',
          type: 'tp',
          reduceOnly: false,
          triggerPrice: '1000',
        }),
        services,
      ),
    ).rejects.toMatchObject({
      code: 'POLICY_REJECTED',
      details: expect.objectContaining({ limit: 'maxNotional' }),
    });

    // Resting non-reduce-only trigger order's triggerPx is incorporated into valuationPrice
    services.orders = async () => [
      {
        coin: 'BTC',
        oid: 7,
        sz: '1',
        limitPx: '100',
        side: 'B',
        reduceOnly: false,
        isTrigger: true,
        triggerPx: '1000',
        orderType: 'Stop Limit',
      },
    ];
    await expect(
      checkRisk(
        config,
        {
          coin: 'BTC',
          size: '0.5',
          price: '100',
          side: 'buy',
          leverage: 1,
          reduceOnly: false,
        },
        services,
      ),
    ).rejects.toMatchObject({
      code: 'POLICY_REJECTED',
      details: expect.objectContaining({ limit: 'maxNotional' }),
    });

    // modifyOrders incorporates original.triggerPx and blocks non-reduce-only market triggers
    const liveCfg = migrate({
      approved: true,
      agentAddress: '0x' + 'b'.repeat(40),
      approvedNetwork: 'testnet',
      masterAddress: '0x' + '1'.repeat(40),
      agentExpiry: Date.now() + 60_000,
      limits: { maxNotional: 200, maxPositionNotional: 200 },
    });
    bindApproval(liveCfg);
    await expect(
      modifyOrders(liveCfg, modifySchema.parse({ oid: 7, size: '1' }), services),
    ).rejects.toMatchObject({
      code: 'POLICY_REJECTED',
      details: expect.objectContaining({ limit: 'maxNotional' }),
    });

    services.orders = async () => [
      {
        coin: 'BTC',
        oid: 8,
        sz: '0.1',
        limitPx: '100',
        side: 'B',
        reduceOnly: false,
        isTrigger: true,
        triggerPx: '110',
        orderType: 'Stop Market',
      },
    ];
    await expect(
      modifyOrders(liveCfg, modifySchema.parse({ oid: 8, size: '0.1' }), services),
    ).rejects.toMatchObject({ code: 'POLICY_REJECTED' });
  });
});

describe('Security Fix 4 & 5: Relay EIP-712 payload validation, signer recovery, and HTTP redirect blocking', () => {
  const master = privateKeyToAccount(generatePrivateKey());
  const attacker = privateKeyToAccount(generatePrivateKey());
  const usdc = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
  const req: QuoteRequest = {
    user: master.address,
    recipient: master.address,
    originChainId: 42161,
    originCurrency: usdc,
    amount: '10000000',
    destinationChainId: 1337,
    destinationCurrency: PERPS_USDC,
    useDepositAddress: true,
    tradeType: 'EXACT_INPUT',
  };

  function buildQuoteWithSign(sign: unknown, endpoint = '/execute/permits') {
    const quote = structuredClone(quoteFixture);
    quote.details.recipient = master.address;
    quote.details.expiresAt = Date.now() + 60_000;
    quote.steps.push({
      id: 'sig',
      kind: 'signature',
      requestId: 'deposit-1',
      depositAddress: '0x' + 'a'.repeat(40),
      items: [
        {
          status: 'incomplete',
          data: {
            sign,
            post: { method: 'POST', endpoint, body: {} },
          },
        },
      ],
    });
    return quote;
  }

  test('validateQuote rejects Hyperliquid signing payloads, chain mismatch, and unbounded/mismatched permits', () => {
    const hlWithdraw = buildQuoteWithSign({
      signatureKind: 'eip712',
      domain: { name: 'HyperliquidSignTransaction', version: '1', chainId: 42161 },
      types: {
        'HyperliquidTransaction:Withdraw': [
          { name: 'destination', type: 'string' },
          { name: 'amount', type: 'string' },
        ],
      },
      primaryType: 'HyperliquidTransaction:Withdraw',
      message: { destination: attacker.address, amount: '1000' },
    });
    expect(() => validateQuote(hlWithdraw, req, 6)).toThrow(/Hyperliquid/);

    const hlExchange = buildQuoteWithSign({
      signatureKind: 'eip712',
      domain: { name: 'Exchange', version: '1', chainId: 1337 },
      types: { Agent: [{ name: 'source', type: 'string' }] },
      primaryType: 'Agent',
      message: { source: 'a' },
    });
    expect(() => validateQuote(hlExchange, req, 6)).toThrow(/Hyperliquid|custody/);

    const wrongChain = buildQuoteWithSign({
      signatureKind: 'eip712',
      domain: { name: 'USD Coin', version: '2', chainId: 1, verifyingContract: usdc },
      types: { Permit: [{ name: 'value', type: 'uint256' }] },
      primaryType: 'Permit',
      message: { value: '10000000' },
    });
    expect(() => validateQuote(wrongChain, req, 6)).toThrow(/originChainId/);

    const unlimitedPermit = buildQuoteWithSign({
      signatureKind: 'eip712',
      domain: { name: 'USD Coin', version: '2', chainId: 42161, verifyingContract: usdc },
      types: { Permit: [{ name: 'value', type: 'uint256' }] },
      primaryType: 'Permit',
      message: { value: (2n ** 256n - 1n).toString() },
    });
    expect(() => validateQuote(unlimitedPermit, req, 6)).toThrow(/exceeds/);

    const wrongTokenPermit = buildQuoteWithSign({
      signatureKind: 'eip712',
      domain: {
        name: 'Other Token',
        version: '2',
        chainId: 42161,
        verifyingContract: '0x' + '9'.repeat(40),
      },
      types: { Permit: [{ name: 'value', type: 'uint256' }] },
      primaryType: 'Permit',
      message: { value: '10000000' },
    });
    expect(() => validateQuote(wrongTokenPermit, req, 6)).toThrow(/origin token/);

    const badPermit2 = buildQuoteWithSign({
      signatureKind: 'eip712',
      domain: { name: 'Permit2', chainId: 42161 },
      types: {
        PermitTransferFrom: [{ name: 'permitted', type: 'TokenPermissions' }],
        TokenPermissions: [
          { name: 'token', type: 'address' },
          { name: 'amount', type: 'uint256' },
        ],
      },
      primaryType: 'PermitTransferFrom',
      message: { permitted: { token: usdc, amount: '99999999' } },
    });
    expect(() => validateQuote(badPermit2, req, 6)).toThrow(/exceeds quoted/);
  });

  test('submitDepositSignature recovers signer and rejects signatures not produced by deposit.recipient', async () => {
    const dir = await makeTemp('bloxwap-sig-recover-');
    const path = join(dir, 'deposits.json');
    const permitSign = {
      signatureKind: 'eip712',
      domain: {
        name: 'USD Coin',
        version: '2',
        chainId: 42161,
        verifyingContract: usdc,
      },
      types: {
        Permit: [
          { name: 'owner', type: 'address' },
          { name: 'spender', type: 'address' },
          { name: 'value', type: 'uint256' },
          { name: 'nonce', type: 'uint256' },
          { name: 'deadline', type: 'uint256' },
        ],
      },
      primaryType: 'Permit',
      message: {
        owner: master.address,
        spender: '0x' + 'b'.repeat(40),
        value: '10000000',
        nonce: '0',
        deadline: '2000000000',
      },
    };
    const quote = buildQuoteWithSign(permitSign);
    expect(() => validateQuote(quote, req, 6)).not.toThrow();
    const dep: Deposit = {
      id: 'dep-permit',
      network: 'testnet',
      recipient: master.address,
      route: 'route',
      quote,
      expiresAt: Date.now() + 60_000,
      state: 'awaiting_funds',
      createdAt: Date.now(),
      completedSteps: [],
    };
    await writeDeposits([dep], path);
    expect(signatureSteps(dep)).toHaveLength(1);

    const typedData = {
      domain: {
        name: 'USD Coin',
        version: '2',
        chainId: 42161,
        verifyingContract: usdc as `0x${string}`,
      },
      types: permitSign.types,
      primaryType: 'Permit' as const,
      message: {
        owner: master.address,
        spender: ('0x' + 'b'.repeat(40)) as `0x${string}`,
        value: 10000000n,
        nonce: 0n,
        deadline: 2000000000n,
      },
    };
    const attackerSig = await attacker.signTypedData(typedData);
    const submit = vi.fn(async () => ({ ok: true }));
    await expect(
      submitDepositSignature('dep-permit', 'sig:0', attackerSig, {
        path,
        submit,
      }),
    ).rejects.toMatchObject({
      code: 'POLICY_REJECTED',
      message: 'Funding signature signer does not match deposit recipient',
    });
    expect(submit).not.toHaveBeenCalled();

    const masterSig = await master.signTypedData(typedData);
    await expect(
      submitDepositSignature('dep-permit', 'sig:0', masterSig, {
        path,
        submit,
      }),
    ).resolves.toMatchObject({ depositId: 'dep-permit' });
    expect(submit).toHaveBeenCalledTimes(1);
  });

  test('jsonRequest refuses HTTP 3xx redirects rather than crossing origins (SSRF protection)', async () => {
    let targetHits = 0;
    const targetServer = createHttpServer((_req, res) => {
      targetHits++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ internal: 'secret' }));
    });
    let redirectServer: ReturnType<typeof createHttpServer> | undefined;
    try {
      await new Promise<void>((res) => targetServer.listen(0, '127.0.0.1', res));
      const targetAddr = targetServer.address() as { port: number };

      let redirectHits = 0;
      redirectServer = createHttpServer((_req, res) => {
        redirectHits++;
        res.writeHead(307, {
          Location: `http://127.0.0.1:${targetAddr.port}/internal`,
        });
        res.end();
      });
      await new Promise<void>((res) =>
        redirectServer!.listen(0, '127.0.0.1', res),
      );
      const redirectAddr = redirectServer.address() as { port: number };

      await expect(
        jsonRequest(
          `http://127.0.0.1:${redirectAddr.port}/execute`,
          { hello: 'world' },
          getRealFetch(),
        ),
      ).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
      expect(redirectHits).toBe(1);
      expect(targetHits).toBe(0);

      // Defense-in-depth: even a custom fetcher ignoring redirect:'error' is rejected
      await expect(
        jsonRequest(
          'https://api.relay.link/execute',
          { ok: true },
          async () =>
            new Response(null, {
              status: 307,
              headers: { location: 'http://127.0.0.1/' },
            }),
        ),
      ).rejects.toMatchObject({ code: 'POLICY_REJECTED' });
    } finally {
      if (redirectServer?.listening) {
        redirectServer.closeAllConnections?.();
        await new Promise<void>((res) => redirectServer!.close(() => res()));
      }
      if (targetServer.listening) {
        targetServer.closeAllConnections?.();
        await new Promise<void>((res) => targetServer.close(() => res()));
      }
    }
  });
});
