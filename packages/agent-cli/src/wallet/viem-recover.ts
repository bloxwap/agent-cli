import { recoverTypedDataAddress } from 'viem/utils';

export function recoverViemTypedDataAddress(
  params: Parameters<typeof recoverTypedDataAddress>[0],
) {
  return recoverTypedDataAddress(params);
}
