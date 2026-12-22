import { expect, test, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
  writeDeposits,
  type Deposit,
  readDeposits,
} from '../src/funding/store.js';
import {
  signatureSteps,
  submitDepositSignature,
} from '../src/funding/signatures.js';
import { quoteFixture } from './fixtures.js';
test('signature steps are ordered, typed and resumable without replaying completed steps', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bloxwap-signatures-'));
  const path = join(dir, 'deposits.json');
  const master = privateKeyToAccount(generatePrivateKey());
  const quote: Deposit['quote'] = structuredClone(quoteFixture);
  quote.details.recipient = master.address;
  const firstSign = {
    signatureKind: 'eip712',
    domain: { name: 'Relay', version: '1', chainId: 42161 },
    types: { Authorize: [{ name: 'nonce', type: 'uint256' }] },
    primaryType: 'Authorize',
    value: { nonce: '1' },
  };
  const secondSign = {
    signatureKind: 'eip712',
    domain: { name: 'Relay', version: '1', chainId: 42161 },
    types: { Authorize: [{ name: 'nonce', type: 'uint256' }] },
    primaryType: 'Authorize',
    value: { nonce: '2' },
  };
  quote.steps = [
    {
      id: 'first',
      kind: 'signature',
      requestId: 'deposit',
      depositAddress: '0x' + 'a'.repeat(40),
      items: [
        {
          status: 'incomplete',
          data: {
            sign: firstSign,
            post: {
              method: 'POST',
              endpoint: '/authorize',
              body: { nonce: 1 },
            },
          },
        },
      ],
    },
    {
      id: 'second',
      kind: 'signature',
      requestId: 'deposit',
      depositAddress: '0x' + 'a'.repeat(40),
      items: [
        {
          status: 'incomplete',
          data: {
            sign: secondSign,
            post: {
              method: 'POST',
              endpoint: '/authorize',
              body: { nonce: 2 },
            },
          },
        },
      ],
    },
  ];
  const deposit: Deposit = {
    id: 'deposit',
    network: 'testnet',
    recipient: master.address,
    route: 'route',
    quote,
    expiresAt: Date.now() + 10000,
    state: 'awaiting_funds',
    baseline: '0',
    createdAt: Date.now(),
    completedSteps: [],
  };
  const submit = vi.fn(async () => ({ ok: true }));
  const sig1 = await master.signTypedData({
    domain: firstSign.domain,
    types: firstSign.types,
    primaryType: 'Authorize',
    message: { nonce: 1n },
  });
  const sig2 = await master.signTypedData({
    domain: secondSign.domain,
    types: secondSign.types,
    primaryType: 'Authorize',
    message: { nonce: 2n },
  });
  try {
    await writeDeposits([deposit], path);
    expect(signatureSteps(deposit)[0].payload).toMatchObject({
      message: { nonce: '1' },
      primaryType: 'Authorize',
    });
    await expect(
      submitDepositSignature('deposit', 'second:0', sig2, {
        path,
        submit,
      }),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    expect(submit).not.toHaveBeenCalled();
    await submitDepositSignature('deposit', 'first:0', sig1, {
      path,
      submit,
    });
    expect((await readDeposits(path))[0].completedSteps).toEqual(['first:0']);
    await submitDepositSignature('deposit', 'second:0', sig2, {
      path,
      submit,
    });
    expect(
      await submitDepositSignature('deposit', 'second:0', sig2, {
        path,
        submit,
      }),
    ).toEqual({ complete: true });
    expect(submit).toHaveBeenCalledTimes(2);
    expect(submit.mock.calls[0]).toEqual([
      `https://api.testnets.relay.link/authorize?signature=${sig1}`,
      { nonce: 1 },
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
