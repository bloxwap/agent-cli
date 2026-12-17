import { describe, expect, test, vi } from 'vitest';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
  atomicWrite,
  bindApproval,
  configPath,
  migrate,
  saveConfig,
  stateDir,
} from '../src/core/config.js';
import { approval, approvalTemplate } from '../src/wallet/approval.js';
import { setActiveRunner, type Runner } from '../src/runner/lifecycle.js';
import { rotationHandoff, type Rotation } from '../src/commands/rotate.js';
import {
  execCommand,
  jsonResponse,
  makeTempDir,
  randomHexAddress,
  setTempEnv,
} from './trade-coverage-helpers.js';

describe('rotate command coverage', () => {
  test('rotationHandoff returns revoke directly when already swapped', async () => {
    const revokeApproval = approval('testnet', 'approveAgent', {
      agentAddress: '0x' + '0'.repeat(40),
      agentName: 'old',
    });
    const rotation = {
      swapped: true,
      revoke: revokeApproval,
    } as unknown as Rotation;
    const swap = vi.fn(async () => {});
    const persist = vi.fn(async () => {});
    const res = await rotationHandoff(rotation, {
      verify: async () => true,
      swap,
      persist,
    });
    expect(res).toBe(revokeApproval);
    expect(swap).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
  });

  test('covers initialization guards, corrupt state, same key, mismatch checks, stale refresh, nonce rejection, default configPath, and revoke visibility', async () => {
    const dir = await makeTempDir('bloxwap-rotate-cov-');

    // Missing masterAddress / agentAddress.
    const cfgUninit = join(dir, 'uninit.json');
    await saveConfig(
      migrate({ network: 'testnet', approvedNetwork: 'testnet' }),
      cfgUninit,
    );
    await expect(
      execCommand('rotate', {}, { configPath: cfgUninit, pretty: false }),
    ).rejects.toMatchObject({ code: 'AGENT_NOT_APPROVED' });

    const masterWallet = privateKeyToAccount(generatePrivateKey());
    const oldKey = generatePrivateKey();
    const oldAddr = privateKeyToAccount(oldKey).address;
    const nextKey = generatePrivateKey();
    const nextAddr = privateKeyToAccount(nextKey).address;
    const thirdKey = generatePrivateKey();
    const thirdAddr = privateKeyToAccount(thirdKey).address;
    setTempEnv('COV_ROT_OLD', oldKey);
    setTempEnv('COV_ROT_NEXT', nextKey);
    setTempEnv('COV_ROT_THIRD', thirdKey);

    const cfgPath = join(dir, 'rotate.json');
    const baseConfig = migrate({
      network: 'testnet',
      approvedNetwork: 'testnet',
      masterAddress: masterWallet.address,
      agentAddress: oldAddr,
      agentName: 'blox-old',
      eoaKeyRef: 'env:COV_ROT_OLD',
      agentExpiry: Date.now() + 86_400_000,
      approved: true,
    });
    bindApproval(baseConfig);
    await saveConfig(baseConfig, cfgPath);

    const rotPath = join(
      stateDir(),
      `rotation-testnet-${masterWallet.address.toLowerCase()}.json`,
    );

    // Same EOA key as current agent rejects.
    await expect(
      execCommand(
        'rotate',
        { eoaKeyRef: 'env:COV_ROT_OLD' },
        { configPath: cfgPath, pretty: false },
      ),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });

    // Corrupt rotation JSON throws non-ENOENT error.
    await writeFile(rotPath, '{corrupt');
    await expect(
      execCommand(
        'rotate',
        { eoaKeyRef: 'env:COV_ROT_NEXT' },
        { configPath: cfgPath, pretty: false },
      ),
    ).rejects.toBeInstanceOf(SyntaxError);
    await rm(rotPath, { force: true });

    let exchangeMode: 'ok' | 'nonce' | 'http500' = 'ok';
    let extraAgents: { address: string; validUntil: number }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: unknown, init?: { body?: string }) => {
        if (String(url).endsWith('/exchange')) {
          if (exchangeMode === 'nonce')
            return jsonResponse({ status: 'err', response: 'Invalid nonce' });
          if (exchangeMode === 'http500')
            return jsonResponse({ error: 'boom' }, 500);
          return jsonResponse({ status: 'ok', response: { type: 'default' } });
        }
        const body = JSON.parse(init?.body ?? '{}') as { type?: string };
        if (body.type === 'extraAgents') return jsonResponse(extraAgents);
        throw new Error(`Unexpected request: ${String(url)} ${body.type}`);
      }),
    );

    // Start valid rotation (creates rotation file).
    const started = (await execCommand(
      'rotate',
      { eoaKeyRef: 'env:COV_ROT_NEXT' },
      { configPath: cfgPath, pretty: false },
    )) as { oldAgent: string; newAgent: string; swapped: boolean };
    expect(started.oldAgent).toBe(oldAddr);
    expect(started.newAgent).toBe(nextAddr);
    expect(started.swapped).toBe(false);

    const savedRot = JSON.parse(await readFile(rotPath, 'utf8')) as Rotation;

    // 1. Account mismatch (old and next).
    await atomicWrite(
      rotPath,
      JSON.stringify({
        ...savedRot,
        old: { ...savedRot.old, masterAddress: randomHexAddress() },
      }),
    );
    await expect(
      execCommand('rotate', {}, { configPath: cfgPath, pretty: false }),
    ).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: 'Rotation belongs to a different account',
    });

    await atomicWrite(
      rotPath,
      JSON.stringify({
        ...savedRot,
        next: { ...savedRot.next, network: 'mainnet' },
      }),
    );
    await expect(
      execCommand('rotate', {}, { configPath: cfgPath, pretty: false }),
    ).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: 'Rotation belongs to a different account',
    });

    // 2. Current signer belongs to neither old nor next.
    await atomicWrite(
      rotPath,
      JSON.stringify({
        ...savedRot,
        old: { ...savedRot.old, agentAddress: thirdAddr },
      }),
    );
    await expect(
      execCommand('rotate', {}, { configPath: cfgPath, pretty: false }),
    ).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: 'Current signer does not belong to this rotation',
    });

    // 3. rotation.swapped && !currentIsNext.
    await atomicWrite(
      rotPath,
      JSON.stringify({ ...savedRot, swapped: true }),
    );
    await expect(
      execCommand('rotate', {}, { configPath: cfgPath, pretty: false }),
    ).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: 'Rotation/config handoff mismatch',
    });

    // 4. Approval fingerprint mismatch (approval and revoke).
    const badApproval = approvalTemplate(savedRot.old, 'approveAgent', {
      agentAddress: thirdAddr,
      agentName: 'tampered',
    });
    await atomicWrite(
      rotPath,
      JSON.stringify({ ...savedRot, approval: badApproval }),
    );
    await expect(
      execCommand('rotate', {}, { configPath: cfgPath, pretty: false }),
    ).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: 'Rotation approval does not match the stored handoff',
    });

    const badRevoke = approvalTemplate(savedRot.old, 'approveAgent', {
      agentAddress: '0x' + '0'.repeat(40),
      agentName: 'wrong-old-name',
    });
    await atomicWrite(
      rotPath,
      JSON.stringify({ ...savedRot, revoke: badRevoke }),
    );
    await expect(
      execCommand('rotate', {}, { configPath: cfgPath, pretty: false }),
    ).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: 'Rotation approval does not match the stored handoff',
    });

    // 5. Stale approval (with and without signature) + stale revoke (with and without revokeSignature).
    await atomicWrite(
      rotPath,
      JSON.stringify({ ...savedRot, approvalCreatedAt: 1 }),
    );
    await expect(
      execCommand(
        'rotate',
        { signature: '0x' + '1'.repeat(130) },
        { configPath: cfgPath, pretty: false },
      ),
    ).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: 'Approval payload expired; sign the regenerated payload',
    });

    await atomicWrite(
      rotPath,
      JSON.stringify({
        ...savedRot,
        approvalCreatedAt: 1,
        revokeCreatedAt: 1,
      }),
    );
    const refreshedBoth = (await execCommand(
      'rotate',
      {},
      { configPath: cfgPath, pretty: false },
    )) as { swapped: boolean };
    expect(refreshedBoth.swapped).toBe(false);

    await atomicWrite(
      rotPath,
      JSON.stringify({ ...savedRot, revokeCreatedAt: 1 }),
    );
    await expect(
      execCommand(
        'rotate',
        { revokeSignature: '0x' + '1'.repeat(130) },
        { configPath: cfgPath, pretty: false },
      ),
    ).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: 'Revoke payload expired; sign the regenerated payload',
    });

    // Restore fresh rotation.
    const freshRot = JSON.parse(await readFile(rotPath, 'utf8')) as Rotation;

    // 6. revokeSignature before swap throws POLICY_REJECTED.
    await expect(
      execCommand(
        'rotate',
        { revokeSignature: '0x' + '1'.repeat(130) },
        { configPath: cfgPath, pretty: false },
      ),
    ).rejects.toMatchObject({
      code: 'POLICY_REJECTED',
      message: 'Approve and swap new agent before revoking old',
    });

    // 7. refreshSigned errors for kind='approval': non-nonce AgentCliError, non-AgentCliError (HTTP 500), and nonceRejected.
    await expect(
      execCommand(
        'rotate',
        { signature: '0x1234' },
        { configPath: cfgPath, pretty: false },
      ),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });

    const approvalSig = await masterWallet.signTypedData(
      freshRot.approval.typedData as Parameters<
        typeof masterWallet.signTypedData
      >[0],
    );
    exchangeMode = 'http500';
    await expect(
      execCommand(
        'rotate',
        { signature: approvalSig },
        { configPath: cfgPath, pretty: false },
      ),
    ).rejects.toMatchObject({ status: 500 });

    exchangeMode = 'nonce';
    await expect(
      execCommand(
        'rotate',
        { signature: approvalSig },
        { configPath: cfgPath, pretty: false },
      ),
    ).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: 'Approval nonce was rejected; sign the regenerated payload',
    });

    // 8. Swap using default configPath() (context.configPath === undefined), submitting signature via refreshSigned,
    //    and hot-swapping activeRunner both during swap and on subsequent already-swapped call.
    const defaultCfg = migrate({
      ...baseConfig,
      revision: 0,
    });
    const defaultCfgFile = configPath();
    await rm(defaultCfgFile, { force: true });
    await saveConfig(defaultCfg);
    try {
      const rotAfterNonce = JSON.parse(
        await readFile(rotPath, 'utf8'),
      ) as Rotation;
      const validApprovalSig = await masterWallet.signTypedData(
        rotAfterNonce.approval.typedData as Parameters<
          typeof masterWallet.signTypedData
        >[0],
      );
      const runnerStub = {
        config: structuredClone(defaultCfg),
        signer: undefined,
      } as unknown as Runner;
      setActiveRunner(runnerStub);

      let exchangeSubmitted = false;
      exchangeMode = 'ok';
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: unknown, init?: { body?: string }) => {
          if (String(url).endsWith('/exchange')) {
            if (exchangeMode === 'nonce')
              return jsonResponse({ status: 'err', response: 'Invalid nonce' });
            if (exchangeMode === 'http500')
              return jsonResponse({ error: 'boom' }, 500);
            exchangeSubmitted = true;
            return jsonResponse({ status: 'ok', response: { type: 'default' } });
          }
          const body = JSON.parse(init?.body ?? '{}') as { type?: string };
          if (body.type === 'extraAgents')
            return jsonResponse(
              exchangeSubmitted ? extraAgents : [],
            );
          throw new Error(`Unexpected request: ${String(url)} ${body.type}`);
        }),
      );
      extraAgents = [
        {
          address: nextAddr,
          validUntil: rotAfterNonce.next.agentExpiry! + 1000,
        },
        {
          address: oldAddr,
          validUntil: baseConfig.agentExpiry! + 1000,
        },
      ];
      const swappedDefault = (await execCommand(
        'rotate',
        { signature: validApprovalSig },
        { pretty: false },
      )) as {
        swapped: boolean;
      };
      expect(swappedDefault.swapped).toBe(true);
      expect(runnerStub.signer?.address.toLowerCase()).toBe(
        nextAddr.toLowerCase(),
      );

      // Already swapped + activeRunner present hits activeRunner update in swapped && !swappedNow branch.
      const resumedWithRunner = (await execCommand(
        'rotate',
        {},
        { pretty: false },
      )) as { swapped: boolean };
      expect(resumedWithRunner.swapped).toBe(true);
      expect(runnerStub.signer?.address.toLowerCase()).toBe(
        nextAddr.toLowerCase(),
      );
      setActiveRunner(undefined);

      // 9. currentIsNext && !rotation.swapped repairs swapped=true, and !verified throws AGENT_NOT_APPROVED.
      const swappedRot = JSON.parse(await readFile(rotPath, 'utf8')) as Rotation;
      await atomicWrite(
        rotPath,
        JSON.stringify({ ...swappedRot, swapped: false }),
      );
      extraAgents = [];
      await expect(
        execCommand('rotate', {}, { pretty: false }),
      ).rejects.toMatchObject({
        code: 'AGENT_NOT_APPROVED',
        message:
          'Replacement agent approval is not visible; keep the old agent until reconciled',
      });

      // 10. Verified with activeRunner === undefined and missing approvalExpiresAt/revokeExpiresAt -> null fallbacks.
      const withoutExpiryFields: Rotation = {
        ...swappedRot,
        swapped: true,
        approvalExpiresAt: undefined,
        revokeExpiresAt: undefined,
      };
      await atomicWrite(rotPath, JSON.stringify(withoutExpiryFields));
      extraAgents = [
        {
          address: nextAddr,
          validUntil: swappedRot.next.agentExpiry! + 1000,
        },
        {
          address: oldAddr,
          validUntil: baseConfig.agentExpiry! + 1000,
        },
      ];
      const resumed = (await execCommand('rotate', {}, { pretty: false })) as {
        approvalExpiresAt: number | null;
        revokeExpiresAt: number | null;
      };
      expect(resumed.approvalExpiresAt).toBeNull();
      expect(resumed.revokeExpiresAt).toBeNull();

      // 11. refreshSigned nonceRejected for kind='revoke'.
      const revokeSig1 = await masterWallet.signTypedData(
        swappedRot.revoke.typedData as Parameters<
          typeof masterWallet.signTypedData
        >[0],
      );
      exchangeMode = 'nonce';
      await expect(
        execCommand('rotate', { revokeSignature: revokeSig1 }, { pretty: false }),
      ).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
        message: 'Approval nonce was rejected; sign the regenerated payload',
      });

      // 12. Revoke submitted but old agent still visible on exchange throws AGENT_NOT_APPROVED.
      const rotForRevoke = JSON.parse(
        await readFile(rotPath, 'utf8'),
      ) as Rotation;
      const revokeSig2 = await masterWallet.signTypedData(
        rotForRevoke.revoke.typedData as Parameters<
          typeof masterWallet.signTypedData
        >[0],
      );
      exchangeMode = 'ok';
      await expect(
        execCommand('rotate', { revokeSignature: revokeSig2 }, { pretty: false }),
      ).rejects.toMatchObject({
        code: 'AGENT_NOT_APPROVED',
        message: 'Old agent revocation is not yet visible',
      });

      // 13. Revoke succeeds when old agent disappears from extraAgents.
      extraAgents = [
        {
          address: nextAddr,
          validUntil: rotForRevoke.next.agentExpiry! + 1000,
        },
      ];
      const finished = (await execCommand(
        'rotate',
        { revokeSignature: revokeSig2 },
        { pretty: false },
      )) as { oldRevoked: boolean };
      expect(finished.oldRevoked).toBe(true);

      // 14. rotation.revoked === true:
      // - with signature: skips archiving
      const withSigOnRevoked = (await execCommand(
        'rotate',
        { signature: '0x' + '1'.repeat(130) },
        { pretty: false },
      )) as { oldRevoked: boolean };
      expect(withSigOnRevoked.oldRevoked).toBe(true);

      // - with revokeSignature (no signature): skips archiving
      const withRevokeSigOnRevoked = (await execCommand(
        'rotate',
        { revokeSignature: revokeSig2 },
        { pretty: false },
      )) as { oldRevoked: boolean };
      expect(withRevokeSigOnRevoked.oldRevoked).toBe(true);

      // - without signature/revokeSignature: archives previous rotation and starts a new one!
      const nextRotation = (await execCommand(
        'rotate',
        { eoaKeyRef: 'env:COV_ROT_THIRD' },
        { pretty: false },
      )) as { oldAgent: string; newAgent: string; oldRevoked: boolean };
      expect(nextRotation.oldAgent).toBe(nextAddr);
      expect(nextRotation.newAgent).toBe(thirdAddr);
      expect(nextRotation.oldRevoked).toBe(false);

      // Complete swap with activeRunner === undefined to cover the no-runner swap branch.
      const thirdRot = JSON.parse(await readFile(rotPath, 'utf8')) as Rotation;
      extraAgents = [
        {
          address: thirdAddr,
          validUntil: thirdRot.next.agentExpiry! + 1000,
        },
      ];
      const swappedThird = (await execCommand('rotate', {}, { pretty: false })) as {
        swapped: boolean;
      };
      expect(swappedThird.swapped).toBe(true);
    } finally {
      await rm(defaultCfgFile, { force: true });
    }
  });
});
