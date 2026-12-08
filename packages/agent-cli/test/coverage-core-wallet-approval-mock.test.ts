import { expect, test, vi } from 'vitest';
import { approval, submitApproval } from '../src/wallet/approval.js';

const masterAddress = '0x' + '7'.repeat(40);

vi.mock('../src/wallet/viem-recover.js', () => ({
  recoverViemTypedDataAddress: vi.fn(async () => masterAddress),
}));

test('submitApproval rejects invalid signature recovery byte even if recovery succeeds', async () => {
  const pending = {
    ...approval(
      'testnet',
      'approveAgent',
      { agentAddress: '0x' + 'a'.repeat(40), agentName: 'agent' },
      123,
    ),
    masterAddress,
  };
  const badRecoverySig = '0x' + '11'.repeat(64) + '1d';
  await expect(
    submitApproval('testnet', pending, badRecoverySig),
  ).rejects.toMatchObject({
    code: 'CONFIG_INVALID',
    message: 'Invalid signature recovery',
  });
});
