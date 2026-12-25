import { secp256k1 } from '@noble/curves/secp256k1.js';
import {
  bytesToHex,
  hashTypedData,
  hexToBytes,
  publicKeyToAddress,
  type TypedDataParams,
} from './eip712.js';

export function createViemAccount(privateKey: `0x${string}`) {
  if (typeof privateKey !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(privateKey))
    throw new Error('Invalid secp256k1 private key');
  const keyBytes = hexToBytes(privateKey);
  const address = publicKeyToAddress(secp256k1.getPublicKey(keyBytes, false));
  return {
    address,
    signTypedData: async (params: TypedDataParams): Promise<`0x${string}`> => {
      const digest = hashTypedData(params);
      const recovered = secp256k1.sign(digest, keyBytes, {
        prehash: false,
        lowS: true,
        format: 'recovered',
      });
      const signature = new Uint8Array(65);
      signature.set(recovered.subarray(1, 65), 0);
      signature[64] = recovered[0] + 27;
      return bytesToHex(signature);
    },
  };
}
