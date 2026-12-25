import { secp256k1 } from '@noble/curves/secp256k1.js';
import {
  hashTypedData,
  hexToBytes,
  publicKeyToAddress,
  type TypedDataParams,
} from './eip712.js';

interface RecoverTypedDataParams extends TypedDataParams {
  signature: `0x${string}` | Uint8Array;
}

function toRecoveryBit(v: number): number {
  if (v === 0 || v === 1) return v;
  if (v === 27 || v === 28) return v - 27;
  throw new Error('Invalid signature recovery value');
}

export async function recoverViemTypedDataAddress(
  params: RecoverTypedDataParams,
): Promise<`0x${string}`> {
  if (!params || typeof params !== 'object' || Array.isArray(params))
    throw new Error('Invalid EIP-712 recovery parameters');
  const sigBytes =
    params.signature instanceof Uint8Array
      ? params.signature
      : hexToBytes(params.signature);
  if (sigBytes.length !== 65) throw new Error('Invalid signature length');
  const recovery = toRecoveryBit(sigBytes[64]);
  const recoveredSig = new Uint8Array(65);
  recoveredSig[0] = recovery;
  recoveredSig.set(sigBytes.subarray(0, 64), 1);
  const digest = hashTypedData(params);
  const compressed = secp256k1.recoverPublicKey(recoveredSig, digest, {
    prehash: false,
  });
  const uncompressed = secp256k1.Point.fromBytes(compressed).toBytes(false);
  return publicKeyToAddress(uncompressed);
}
