import { describe, expect, test } from 'vitest';
import { privateKeyToAccount } from 'viem/accounts';
import { hashTypedData as viemHashTypedData } from 'viem';
import { recoverTypedDataAddress as viemRecoverTypedDataAddress } from 'viem/utils';
import {
  bytesToHex,
  checksumAddress,
  hashTypedData,
  hexToBytes,
  publicKeyToAddress,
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

  test('fuzz-hardening: rejects malformed inputs, deep arrays, negative hex, prototype reads, and matches viem on EIP712Domain & Uint8Array sigs', async () => {
    // Malformed low-level helpers throw clean Errors, not TypeError/SyntaxError/RangeError
    for (const bad of [null, undefined, 123, {}, [], Symbol('x'), Object.create(null)]) {
      expect(() => bytesToHex(bad as never)).toThrow('Expected Uint8Array');
      expect(() => hexToBytes(bad as never)).toThrow('Invalid hex string');
      expect(() => checksumAddress(bad as never)).toThrow('Invalid address');
      expect(() => publicKeyToAddress(bad as never)).toThrow(
        'Expected 65-byte uncompressed public key',
      );
      expect(() => createViemAccount(bad as never)).toThrow(
        'Invalid secp256k1 private key',
      );
      expect(() => hashTypedData(bad as never)).toThrow();
      await expect(recoverViemTypedDataAddress(bad as never)).rejects.toThrow(
        /Invalid (?:EIP-712 recovery parameters|hex string)/,
      );
    }
    expect(() => checksumAddress(['0x' + '11'.repeat(20)] as never)).toThrow(
      'Invalid address',
    );
    expect(() => hexToBytes('0x123')).toThrow('Invalid hex string');
    expect(() => hexToBytes('0xzzzz')).toThrow('Invalid hex character');

    // Negative hex & huge digit strings fail with normal Error (not SyntaxError)
    for (const badInt of ['-0x10', '-0x0', '9'.repeat(120), 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      let caught: unknown;
      try {
        hashTypedData({
          domain: { name: 'X' },
          types: { M: [{ name: 'a', type: 'int256' }] },
          primaryType: 'M',
          message: { a: badInt },
        });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(caught).not.toBeInstanceOf(SyntaxError);
    }

    // Integer range checks
    expect(() =>
      hashTypedData({
        domain: { name: 'X' },
        types: { M: [{ name: 'a', type: 'uint8' }] },
        primaryType: 'M',
        message: { a: -1n },
      }),
    ).toThrow('Unsigned uint8 out of range');
    expect(() =>
      hashTypedData({
        domain: { name: 'X' },
        types: { M: [{ name: 'a', type: 'int8' }] },
        primaryType: 'M',
        message: { a: 128n },
      }),
    ).toThrow('Signed int8 out of range');

    // Nested array depth bomb blocked without stack overflow
    let deepType = 'uint256';
    let deepVal: unknown = 1n;
    for (let i = 0; i < 70; i++) {
      deepType += '[]';
      deepVal = [deepVal];
    }
    expect(() =>
      hashTypedData({
        domain: { name: 'X' },
        types: { M: [{ name: 'a', type: deepType }] },
        primaryType: 'M',
        message: { a: deepVal },
      }),
    ).toThrow('EIP-712 nesting depth exceeded');

    // Zero-length fixed arrays, malformed fields, prototype properties, array messages, non-string primaryType
    expect(() =>
      hashTypedData({
        domain: { name: 'X' },
        types: { M: [{ name: 'a', type: 'uint256[0]' }] },
        primaryType: 'M',
        message: { a: [] },
      }),
    ).toThrow();
    for (const badFields of [
      null,
      [null],
      [{ name: 'a', type: 123 }],
      [{ type: 'uint256' }],
      [{ name: 'a, uint256 b', type: 'uint256' }],
    ]) {
      expect(() =>
        hashTypedData({
          domain: { name: 'X' },
          types: { M: badFields as never },
          primaryType: 'M',
          message: { a: 1n },
        }),
      ).toThrow();
    }
    expect(() =>
      hashTypedData({
        domain: { name: 'X' },
        types: { M: [{ name: '__proto__', type: 'A' }], A: [] },
        primaryType: 'M',
        message: {},
      }),
    ).toThrow('Expected struct object for A');
    expect(() =>
      hashTypedData({
        domain: { name: 'X' },
        types: { M: [] },
        primaryType: 'M',
        message: [] as never,
      }),
    ).toThrow('Invalid EIP-712 message');
    expect(() =>
      hashTypedData({
        domain: { name: 'X' },
        types: { M: [] },
        primaryType: ['M'] as never,
        message: {},
      }),
    ).toThrow('Invalid EIP-712 primaryType');

    // EIP712Domain primaryType parity & Uint8Array signature recovery with v=0/1
    const domainOnly: TypedDataParams = {
      domain: {
        name: 'DomainOnly',
        version: '1',
        chainId: 42161,
        verifyingContract: '0x0000000000000000000000000000000000000000',
      },
      types: {},
      primaryType: 'EIP712Domain',
    };
    expect(bytesToHex(hashTypedData(domainOnly))).toBe(
      viemHashTypedData(domainOnly as never),
    );
    const local = createViemAccount(KEY_A);
    const sigHex = await local.signTypedData(domainOnly);
    const sigBytes = hexToBytes(sigHex);
    sigBytes[64] -= 27; // 0 or 1 recovery bit
    expect(
      await recoverViemTypedDataAddress({ ...domainOnly, signature: sigBytes }),
    ).toBe(local.address);
    await expect(
      recoverViemTypedDataAddress({
        ...domainOnly,
        signature: new Uint8Array(64),
      }),
    ).rejects.toThrow('Invalid signature length');
  });
});
