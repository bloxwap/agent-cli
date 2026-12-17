import { describe, expect, test, vi } from 'vitest';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
  atomicWrite,
  migrate,
  saveConfig,
  stateDir,
} from '../src/core/config.js';
import {
  APPROVAL_MAX_AGE_MS,
  type Approval,
} from '../src/wallet/approval.js';
import '../src/commands/init.js';
import {
  execCommand,
  jsonResponse,
  makeTempDir,
  randomHexAddress,
  setTempEnv,
} from './trade-coverage-helpers.js';

describe('init command coverage', () => {
  test('validates network, masterAddress, and expiry guards', async () => {
    const dir = await makeTempDir('bloxwap-init-guards-');
    const agentKey = generatePrivateKey();
    const agentAddr = privateKeyToAccount(agentKey).address;
    setTempEnv('COV_INIT_KEY_1', agentKey);

    const cfgApprovedNet = join(dir, 'approved-net.json');
    await saveConfig(
      migrate({
        network: 'testnet',
        approvedNetwork: 'testnet',
        masterAddress: randomHexAddress(),
      }),
      cfgApprovedNet,
    );
    await expect(
      execCommand(
        'init',
        { qr: false },
        { configPath: cfgApprovedNet, network: 'mainnet', pretty: false },
      ),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });

    const cfgUnapprovedAgent = join(dir, 'unapproved-agent.json');
    const master1 = randomHexAddress();
    await saveConfig(
      migrate({
        network: 'testnet',
        agentAddress: agentAddr,
        masterAddress: master1,
        eoaKeyRef: 'env:COV_INIT_KEY_1',
      }),
      cfgUnapprovedAgent,
    );
    await expect(
      execCommand(
        'init',
        { qr: false },
        { configPath: cfgUnapprovedAgent, network: 'mainnet', pretty: false },
      ),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });

    await expect(
      execCommand(
        'init',
        { masterAddress: randomHexAddress(), qr: false },
        { configPath: cfgUnapprovedAgent, network: 'testnet', pretty: false },
      ),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });

    const cfgNoMaster = join(dir, 'no-master.json');
    await saveConfig(migrate({ network: 'testnet' }), cfgNoMaster);
    await expect(
      execCommand('init', { qr: false }, { configPath: cfgNoMaster, pretty: false }),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });

    const cfgExpiry = join(dir, 'expiry.json');
    await saveConfig(
      migrate({ network: 'testnet', masterAddress: randomHexAddress() }),
      cfgExpiry,
    );
    await expect(
      execCommand(
        'init',
        { validUntil: Date.now() - 10_000, qr: false },
        { configPath: cfgExpiry, pretty: false },
      ),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    await expect(
      execCommand(
        'init',
        { validUntil: Date.now() + 181 * 86_400_000, qr: false },
        { configPath: cfgExpiry, pretty: false },
      ),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
  });

  test('covers builder approval lifecycle, cached approval fallback, stale/corrupt files, and submit errors', async () => {
    const dir = await makeTempDir('bloxwap-init-full-');
    const masterWallet = privateKeyToAccount(generatePrivateKey());
    const agentKey = generatePrivateKey();
    const agentAddr = privateKeyToAccount(agentKey).address;
    setTempEnv('COV_INIT_KEY_2', agentKey);

    const cfgPath = join(dir, 'config.json');
    const validUntil = Date.now() + 7 * 86_400_000;
    await saveConfig(
      migrate({
        network: 'testnet',
        masterAddress: masterWallet.address,
        agentAddress: agentAddr,
        eoaKeyRef: 'env:COV_INIT_KEY_2',
        builder: {
          address: '0x71b09A08257078A4d642F7Dd7315e656c837329a',
          fee: 10,
        },
      }),
      cfgPath,
    );

    let exchangeMode: 'ok' | 'nonce' | 'http500' = 'ok';
    let approvedOnExchange = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: unknown, init?: { body?: string }) => {
        const href = String(url);
        if (href.endsWith('/exchange')) {
          if (exchangeMode === 'nonce')
            return jsonResponse({ status: 'err', response: 'Invalid nonce' });
          if (exchangeMode === 'http500')
            return jsonResponse({ error: 'server boom' }, 500);
          return jsonResponse({ status: 'ok', response: { type: 'default' } });
        }
        const body = JSON.parse(init?.body ?? '{}') as { type?: string };
        if (body.type === 'extraAgents')
          return jsonResponse(
            approvedOnExchange
              ? [{ address: agentAddr, validUntil: validUntil + 1000 }]
              : [],
          );
        if (body.type === 'maxBuilderFee')
          return jsonResponse(approvedOnExchange ? 10 : 0);
        if (body.type === 'referral')
          return jsonResponse({ referredBy: { code: 'BLOXWAP' } });
        throw new Error(`Unexpected request: ${href} ${body.type}`);
      }),
    );

    // Same masterAddress & network passes guards and creates both agent & builder approvals.
    const first = (await execCommand(
      'init',
      {
        masterAddress: masterWallet.address,
        eoaKeyRef: 'env:COV_INIT_KEY_2',
        validUntil,
        qr: false,
      },
      { configPath: cfgPath, network: 'testnet', pretty: false },
    )) as {
      approvals: { agent: Approval; builder: Approval; createdAt: number };
      approved: boolean;
    };
    expect(first.approved).toBe(false);
    expect(first.approvals.builder).toBeDefined();

    const approvalPath = join(
      stateDir(),
      `approval-testnet-${masterWallet.address.toLowerCase()}-${agentAddr.toLowerCase()}.json`,
    );

    // Stored approval without expiresAt falls back to createdAt + APPROVAL_MAX_AGE_MS.
    const storedWithoutExpiry = JSON.parse(
      await readFile(approvalPath, 'utf8'),
    ) as Record<string, unknown>;
    delete storedWithoutExpiry.expiresAt;
    await atomicWrite(approvalPath, JSON.stringify(storedWithoutExpiry));

    const reused = (await execCommand(
      'init',
      { validUntil, qr: false },
      { configPath: cfgPath, pretty: false },
    )) as { approvalExpiresAt: number; approvals: { agent: Approval; builder: Approval } };
    expect(reused.approvalExpiresAt).toBe(
      (storedWithoutExpiry.createdAt as number) + APPROVAL_MAX_AGE_MS,
    );

    // Non-nonce AgentCliError from submitApproval is rethrown directly.
    await expect(
      execCommand(
        'init',
        { validUntil, signature: '0x1234', qr: false },
        { configPath: cfgPath, pretty: false },
      ),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });

    // Non-AgentCliError (HTTP 500 object) from submitApproval is rethrown directly.
    exchangeMode = 'http500';
    const agentSig500 = await masterWallet.signTypedData(
      reused.approvals.agent.typedData as Parameters<
        typeof masterWallet.signTypedData
      >[0],
    );
    await expect(
      execCommand(
        'init',
        { validUntil, signature: agentSig500, qr: false },
        { configPath: cfgPath, pretty: false },
      ),
    ).rejects.toMatchObject({ status: 500 });

    // Nonce rejection regenerates approvals and throws CONFIG_INVALID.
    exchangeMode = 'nonce';
    await expect(
      execCommand(
        'init',
        { validUntil, signature: agentSig500, qr: false },
        { configPath: cfgPath, pretty: false },
      ),
    ).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: 'Approval nonce was rejected; sign the regenerated payload',
    });

    // Submit regenerated agent + builder signatures successfully.
    const freshPending = JSON.parse(await readFile(approvalPath, 'utf8')) as {
      agent: Approval;
      builder: Approval;
    };
    const agentSig = await masterWallet.signTypedData(
      freshPending.agent.typedData as Parameters<
        typeof masterWallet.signTypedData
      >[0],
    );
    const builderSig = await masterWallet.signTypedData(
      freshPending.builder.typedData as Parameters<
        typeof masterWallet.signTypedData
      >[0],
    );
    exchangeMode = 'ok';
    approvedOnExchange = true;
    const completed = (await execCommand(
      'init',
      {
        validUntil,
        signature: agentSig,
        builderSignature: builderSig,
        qr: false,
      },
      { configPath: cfgPath, pretty: false },
    )) as { approved: boolean };
    expect(completed.approved).toBe(true);

    // Stale stored approval regenerates when no signature is provided, and rejects when signature/builderSignature is provided.
    const stalePayload = { ...freshPending, createdAt: 1, expiresAt: 2 };
    await atomicWrite(approvalPath, JSON.stringify(stalePayload));
    const regeneratedOk = (await execCommand(
      'init',
      { validUntil, qr: false },
      { configPath: cfgPath, pretty: false },
    )) as { approved: boolean };
    expect(regeneratedOk.approved).toBe(true);

    await atomicWrite(approvalPath, JSON.stringify(stalePayload));
    await expect(
      execCommand(
        'init',
        { validUntil, signature: agentSig, qr: false },
        { configPath: cfgPath, pretty: false },
      ),
    ).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: 'Approval payload expired; sign the regenerated payload',
    });

    await atomicWrite(approvalPath, JSON.stringify(stalePayload));
    await expect(
      execCommand(
        'init',
        { validUntil, builderSignature: builderSig, qr: false },
        { configPath: cfgPath, pretty: false },
      ),
    ).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: 'Approval payload expired; sign the regenerated payload',
    });

    // Corrupt approval JSON throws non-ENOENT/non-ESTALE error.
    await writeFile(approvalPath, '{not-valid-json');
    await expect(
      execCommand(
        'init',
        { validUntil, qr: false },
        { configPath: cfgPath, pretty: false },
      ),
    ).rejects.toBeInstanceOf(SyntaxError);

    // builderSignature when builder fee is 0 (no pending.builder) skips builder submission cleanly,
    // and omitted validUntil covers default 179-day expiry + reusing saved config.agentExpiry + context.paper=false.
    const cfgNoBuilder = join(dir, 'no-builder.json');
    const master2 = privateKeyToAccount(generatePrivateKey());
    await saveConfig(
      migrate({
        network: 'testnet',
        masterAddress: master2.address,
        eoaKeyRef: 'env:COV_INIT_KEY_2',
      }),
      cfgNoBuilder,
    );
    approvedOnExchange = false;
    const defaultExpiryRes = (await execCommand(
      'init',
      { qr: false },
      { configPath: cfgNoBuilder, paper: false, pretty: false },
    )) as { expiry: number };
    expect(defaultExpiryRes.expiry).toBeGreaterThan(Date.now());

    const noBuilderRes = (await execCommand(
      'init',
      { builderSignature: '0x' + '1'.repeat(130), qr: false },
      { configPath: cfgNoBuilder, paper: false, pretty: false },
    )) as { approved: boolean; expiry: number };
    expect(noBuilderRes.approved).toBe(false);
    expect(noBuilderRes.expiry).toBe(defaultExpiryRes.expiry);
  });
});
