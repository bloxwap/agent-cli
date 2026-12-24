import { describe, expect, test } from 'vitest';
import { privateKeyToAccount } from 'viem/accounts';
import { hashTypedData as viemHashTypedData } from 'viem';
import { recoverTypedDataAddress as viemRecoverTypedDataAddress } from 'viem/utils';
import {
  bytesToHex,
  hashTypedData,
  type TypedDataParams,
} from '../src/wallet/eip712.js';
import { createViemAccount } from '../src/wallet/viem-account.js';
import { recoverViemTypedDataAddress } from '../src/wallet/viem-recover.js';

const KEY_A = ('0x' + '11'.repeat(32)) as `0x${string}`;
const KEY_B = ('0x' + 'ab'.repeat(32)) as `0x${string}`;
const ARBITRUM_USDC = '0xaf88d065e77c8cc2239327c5edb3a432268e5831';
const ARBITRUM_WETH = '0x82af49447d8a07e3bd95bd0d56f35241523fbab1';

describe('EIP-712 + secp256k1 byte-for-byte parity with viem', () => {
  test('derives identical EIP-55 checksummed addresses', () => {
    for (const key of [KEY_A, KEY_B]) {
      expect(createViemAccount(key).address).toBe(
        privateKeyToAccount(key).address,
      );
    }
  });

  test('matches viem hash, signature, and recovery across Hyperliquid and Permit2 typed data', async () => {
    const local = createViemAccount(KEY_A);
    const ref = privateKeyToAccount(KEY_A);

    const cases: (TypedDataParams & { name: string })[] = [
      {
        name: 'Hyperliquid L1 Agent',
        domain: {
          name: 'Exchange',
          version: '1',
          chainId: 1337,
          verifyingContract: '0x0000000000000000000000000000000000000000',
        },
        types: {
          Agent: [
            { name: 'source', type: 'string' },
            { name: 'connectionId', type: 'bytes32' },
          ],
        },
        primaryType: 'Agent',
        message: {
          source: 'a',
          connectionId: '0x' + 'de'.repeat(32),
        },
      },
      {
        name: 'Hyperliquid ApproveAgent',
        domain: {
          name: 'HyperliquidSignTransaction',
          version: '1',
          chainId: 42161,
          verifyingContract: '0x0000000000000000000000000000000000000000',
        },
        types: {
          'HyperliquidTransaction:ApproveAgent': [
            { name: 'hyperliquidChain', type: 'string' },
            { name: 'agentAddress', type: 'address' },
            { name: 'agentName', type: 'string' },
            { name: 'nonce', type: 'uint64' },
          ],
        },
        primaryType: 'HyperliquidTransaction:ApproveAgent',
        message: {
          hyperliquidChain: 'Mainnet',
          agentAddress: ref.address,
          agentName: 'bloxwap-agent',
          nonce: 1700000000000,
        },
      },
      {
        name: 'Permit2 PermitBatchTransferFrom with nested structs, arrays, signed ints, bool, bytes, and salt',
        domain: {
          name: 'Permit2',
          chainId: 42161,
          verifyingContract: '0x000000000022d473030f116ddee9f6b43ac78ba3',
          salt: '0x' + '42'.repeat(32),
        },
        types: {
          PermitBatchTransferFrom: [
            { name: 'permitted', type: 'TokenPermissions[]' },
            { name: 'spender', type: 'address' },
            { name: 'nonce', type: 'uint256' },
            { name: 'deadline', type: 'uint256' },
            { name: 'flags', type: 'bool' },
            { name: 'delta', type: 'int128' },
            { name: 'tag', type: 'bytes4' },
            { name: 'extra', type: 'bytes' },
            { name: 'pair', type: 'uint16[2]' },
          ],
          TokenPermissions: [
            { name: 'token', type: 'address' },
            { name: 'amount', type: 'uint256' },
          ],
        },
        primaryType: 'PermitBatchTransferFrom',
        message: {
          permitted: [
            {
              token: ARBITRUM_USDC,
              amount: 10_000_000n,
            },
            {
              token: ARBITRUM_WETH,
              amount: 250_000_000n,
            },
          ],
          spender: ref.address,
          nonce: 999n,
          deadline: 1893456000n,
          flags: true,
          delta: -123456789n,
          tag: '0xdeadbeef',
          extra: '0x010203',
          pair: [7, 65535],
        },
      },
    ];

    for (const tc of cases) {
      const expectedHash = viemHashTypedData(tc as never);
      expect(bytesToHex(hashTypedData(tc)), tc.name).toBe(expectedHash);

      const expectedSig = await ref.signTypedData(tc as never);
      const actualSig = await local.signTypedData(tc);
      expect(actualSig, tc.name).toBe(expectedSig);

      const recovered = await recoverViemTypedDataAddress({
        ...tc,
        signature: expectedSig,
      });
      const viemRecovered = await viemRecoverTypedDataAddress({
        ...tc,
        signature: actualSig,
      } as Parameters<typeof viemRecoverTypedDataAddress>[0]);
      expect(recovered, tc.name).toBe(ref.address);
      expect(viemRecovered, tc.name).toBe(ref.address);
    }
  });

  test('rejects invalid private keys, bad signatures, invalid types, and bad checksums', async () => {
    expect(() =>
      createViemAccount(('0x' + '00'.repeat(32)) as `0x${string}`),
    ).toThrow();
    expect(() => createViemAccount('0x1234')).toThrow();

    const base = {
      domain: { name: 'Test', version: '1', chainId: 1 },
      types: { Msg: [{ name: 'a', type: 'uint256' }] },
      primaryType: 'Msg',
      message: { a: 1n },
    };
    await expect(
      recoverViemTypedDataAddress({
        ...base,
        signature: ('0x' + '11'.repeat(64) + '1d') as `0x${string}`,
      }),
    ).rejects.toThrow();

    expect(() =>
      hashTypedData({
        domain: { name: 'Test' },
        types: { Bad: [{ name: 'x', type: 'uint' }] },
        primaryType: 'Bad',
        message: { x: 1n },
      }),
    ).toThrow();

    // Mixed-case address with invalid EIP-55 checksum
    const validAddr = privateKeyToAccount(KEY_A).address;
    const flipped =
      validAddr.slice(0, -1) +
      (validAddr.at(-1) === validAddr.at(-1)!.toUpperCase()
        ? validAddr.at(-1)!.toLowerCase()
        : validAddr.at(-1)!.toUpperCase());
    expect(() =>
      hashTypedData({
        domain: { name: 'Test' },
        types: { Addr: [{ name: 'to', type: 'address' }] },
        primaryType: 'Addr',
        message: { to: flipped },
      }),
    ).toThrow();
  });
});
