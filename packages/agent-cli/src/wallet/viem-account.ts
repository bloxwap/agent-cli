import { privateKeyToAccount } from 'viem/accounts';

export function createViemAccount(privateKey: `0x${string}`) {
  return privateKeyToAccount(privateKey);
}
