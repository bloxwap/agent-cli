import { describe, expect, test, vi } from 'vitest';
import { join } from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { bindApproval, migrate, saveConfig } from '../src/core/config.js';
import { type Approval } from '../src/wallet/approval.js';
import { setActiveRunner, type Runner } from '../src/runner/lifecycle.js';
import '../src/commands/revoke.js';
import {
  execCommand,
  jsonResponse,
  makeTempDir,
  randomHexAddress,
  setTempEnv,
} from './trade-coverage-helpers.js';

describe('revoke command coverage', () => {
  test('rejects missing agentAddress and handles no activeRunner plus visible/cleared exchange revocation', async () => {
    const dir = await makeTempDir('bloxwap-revoke-cov-');
    const cfgMissingAgent = join(dir, 'no-agent.json');
    await saveConfig(
      migrate({
        network: 'testnet',
        approvedNetwork: 'testnet',
        masterAddress: randomHexAddress(),
      }),
      cfgMissingAgent,
    );
    await expect(
      execCommand(
        'revoke',
        {},
        { configPath: cfgMissingAgent, pretty: false },
      ),
    ).rejects.toMatchObject({ code: 'AGENT_NOT_APPROVED' });

    const masterWallet = privateKeyToAccount(generatePrivateKey());
    const agentAddr = randomHexAddress();
    const cfgPath = join(dir, 'revoke.json');
    const cfg = migrate({
      network: 'testnet',
      approvedNetwork: 'testnet',
      masterAddress: masterWallet.address,
      agentAddress: agentAddr,
      agentExpiry: Date.now() + 86_400_000,
      approved: true,
    });
    bindApproval(cfg);
    await saveConfig(cfg, cfgPath);

    // First call with activeRunner === undefined prepares revocation payload.
    const prepared = (await execCommand(
      'revoke',
      {},
      { configPath: cfgPath, pretty: false },
    )) as { approval: Approval; exchangeRevoked: boolean };
    expect(prepared.exchangeRevoked).toBe(false);

    const sig = await masterWallet.signTypedData(
      prepared.approval.typedData as Parameters<
        typeof masterWallet.signTypedData
      >[0],
    );

    let extraAgents: { address: string }[] = [{ address: agentAddr }];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: unknown, init?: { body?: string }) => {
        if (String(url).endsWith('/exchange'))
          return jsonResponse({ status: 'ok', response: { type: 'default' } });
        const body = JSON.parse(init?.body ?? '{}') as { type?: string };
        if (body.type === 'extraAgents') return jsonResponse(extraAgents);
        throw new Error(`Unexpected request: ${String(url)} ${body.type}`);
      }),
    );

    await expect(
      execCommand(
        'revoke',
        { signature: sig },
        { configPath: cfgPath, pretty: false },
      ),
    ).rejects.toMatchObject({
      code: 'AGENT_NOT_APPROVED',
      message:
        'Exchange revocation is not yet visible; the agent remains locally disabled',
    });

    extraAgents = [{ address: randomHexAddress() }];
    const revoked = (await execCommand(
      'revoke',
      { signature: sig },
      { configPath: cfgPath, pretty: false },
    )) as { exchangeRevoked: boolean };
    expect(revoked.exchangeRevoked).toBe(true);

    // Active runner present + cancelOrders=true before revocation + activeRunner cleared on both local and exchange revocation.
    const masterWallet2 = privateKeyToAccount(generatePrivateKey());
    const agentKey2 = generatePrivateKey();
    const agentAddr2 = privateKeyToAccount(agentKey2).address;
    setTempEnv('COV_REVOKE_KEY', agentKey2);
    const cfgPath2 = join(dir, 'revoke-active-runner.json');
    const cfg2 = migrate({
      network: 'testnet',
      approvedNetwork: 'testnet',
      masterAddress: masterWallet2.address,
      agentAddress: agentAddr2,
      eoaKeyRef: 'env:COV_REVOKE_KEY',
      agentExpiry: Date.now() + 86_400_000,
      approved: true,
    });
    bindApproval(cfg2);
    await saveConfig(cfg2, cfgPath2);

    const runnerStub = {
      config: structuredClone(cfg2),
      signer: {
        address: agentAddr2 as `0x${string}`,
        signTypedData: async () => '0x' as `0x${string}`,
      },
    } as unknown as Runner;
    setActiveRunner(runnerStub);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: unknown, init?: { body?: string }) => {
        if (String(url).endsWith('/exchange'))
          return jsonResponse({ status: 'ok', response: { type: 'default' } });
        const body = JSON.parse(init?.body ?? '{}') as { type?: string };
        if (body.type === 'frontendOpenOrders') return jsonResponse([]);
        if (body.type === 'extraAgents') return jsonResponse([]);
        throw new Error(`Unexpected request: ${String(url)} ${body.type}`);
      }),
    );

    const prepWithRunner = (await execCommand(
      'revoke',
      { cancelOrders: true },
      { configPath: cfgPath2, pretty: false },
    )) as { approval: Approval; exchangeRevoked: boolean };
    expect(prepWithRunner.exchangeRevoked).toBe(false);
    expect(runnerStub.signer).toBeUndefined();
    expect(runnerStub.config.revoked).toBe(true);

    const sig2 = await masterWallet2.signTypedData(
      prepWithRunner.approval.typedData as Parameters<
        typeof masterWallet2.signTypedData
      >[0],
    );
    const doneWithRunner = (await execCommand(
      'revoke',
      { signature: sig2 },
      { configPath: cfgPath2, pretty: false },
    )) as { exchangeRevoked: boolean };
    expect(doneWithRunner.exchangeRevoked).toBe(true);
    expect(runnerStub.signer).toBeUndefined();
    expect(runnerStub.config.eoaKeyRef).toBeUndefined();
  });
});
