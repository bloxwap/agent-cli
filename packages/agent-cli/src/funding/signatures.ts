import { createHash } from 'node:crypto';
import { withFileLock } from '../core/lock.js';
import { isTerminalDeposit } from './status.js';
import { AgentCliError } from '../errors/index.js';
import { jsonRequest } from '../core/http.js';
import {
  validateRelayEndpoint,
  validateRelaySignaturePayload,
  type RelaySignatureContext,
  type ValidatedEip712Payload,
} from './signature-validation.js';
import {
  readDeposits,
  updateDeposits,
  depositPath,
  selectDeposit,
  type Deposit,
} from './store.js';

function depositSignatureContext(deposit: Deposit): RelaySignatureContext {
  const input = deposit.quote.details.currencyIn;
  const originChainId =
    typeof input?.currency?.chainId === 'number'
      ? input.currency.chainId
      : undefined;
  const originCurrency =
    typeof input?.currency?.address === 'string'
      ? input.currency.address
      : undefined;
  return {
    originChainId,
    originCurrency,
    amount: input?.amount,
    recipient: deposit.recipient,
  };
}

export function signatureSteps(deposit: Deposit) {
  const completed = new Set(deposit.completedSteps);
  const context = depositSignatureContext(deposit);
  return deposit.quote.steps.flatMap((step) =>
    step.kind === 'signature'
      ? step.items.map((item, index) => {
          const id = `${step.id}:${index}`;
          const payload = signaturePayload(item.data.sign, context);
          return {
            id,
            requiresSignature: !completed.has(id),
            payload,
            deeplink: `ethereum:${deposit.recipient}?request=${encodeURIComponent(JSON.stringify(payload))}`,
            post: item.data.post,
            check: item.check,
          };
        })
      : [],
  );
}
export async function submitDepositSignature(
  depositId: string,
  stepId: string,
  signature: string,
  options: {
    path?: string;
    base?: string;
    submit?: (url: string, body: unknown) => Promise<unknown>;
    check?: (url: string) => Promise<unknown>;
    account?: { network: Deposit['network']; recipient: string };
  } = {},
) {
  if (!/^0x[0-9a-fA-F]{130}$/.test(signature))
    throw new AgentCliError('CONFIG_INVALID', 'Expected wallet signature');
  return withFileLock((options.path ?? depositPath()) + '.lock', async () => {
    const deposits = await readDeposits(options.path);
    const deposit = selectDeposit(deposits, depositId, options.account);
    if (isTerminalDeposit(deposit.state))
      throw new AgentCliError(
        'CONFIG_INVALID',
        'Cannot submit a signature for a terminal deposit',
      );
    if (
      deposit.state === 'awaiting_funds' &&
      Date.now() > deposit.expiresAt &&
      !deposit.stepClaims?.[stepId]
    )
      throw new AgentCliError('CONFIG_INVALID', 'Deposit quote expired');
    const pending = signatureSteps(deposit).filter((s) => s.requiresSignature);
    if (!pending.length) return { complete: true };
    const step = pending[0];
    if (step.id !== stepId)
      throw new AgentCliError(
        'CONFIG_INVALID',
        'Submit signatures in step order',
        { nextStep: step.id },
      );
    const { recoverViemTypedDataAddress } = await import(
      '../wallet/viem-recover.js'
    );
    let recovered: string;
    try {
      recovered = await recoverViemTypedDataAddress({
        domain: step.payload.domain,
        types: step.payload.types,
        primaryType: step.payload.primaryType,
        message: step.payload.message,
        signature: signature as `0x${string}`,
      });
    } catch {
      throw new AgentCliError(
        'CONFIG_INVALID',
        'Invalid EIP-712 funding signature',
      );
    }
    if (recovered.toLowerCase() !== deposit.recipient.toLowerCase())
      throw new AgentCliError(
        'POLICY_REJECTED',
        'Funding signature signer does not match deposit recipient',
        { expected: deposit.recipient, recovered },
      );
    const post = step.post as {
      endpoint: string;
      method: string;
      body: Record<string, unknown>;
    };
    if (!post || post.method !== 'POST')
      throw new AgentCliError(
        'UPSTREAM_ERROR',
        'Invalid signature submission endpoint',
      );
    const base =
      options.base ??
      (deposit.network === 'testnet'
        ? 'https://api.testnets.relay.link'
        : 'https://api.relay.link');
    const url = validateRelayEndpoint(post.endpoint, base, 'post');
    const claim = deposit.stepClaims?.[stepId];
    if (claim) {
      if (step.check?.method === 'GET') {
        const checkUrl = validateRelayEndpoint(
          step.check.endpoint,
          base,
          'check',
        );
        const status = (await (options.check ?? jsonRequest)(
          checkUrl.toString(),
        )) as { status?: string } | null;
        if (
          status &&
          typeof status === 'object' &&
          (status.status === 'complete' || status.status === 'success')
        ) {
          await updateDeposits(options.path, (fresh) => {
            const current = selectDeposit(fresh, depositId, options.account);
            current.completedSteps.push(stepId);
            delete current.stepClaims?.[stepId];
          });
          return { depositId, reconciled: true };
        }
      }
      throw new AgentCliError(
        'NETWORK_ERROR',
        'Signature step outcome is unresolved; reconcile before retrying',
        { outcome: 'unknown', depositId, stepId },
        false,
      );
    }
    // Relay's generic step contract puts the wallet signature in the query.
    url.searchParams.set('signature', signature);
    await updateDeposits(options.path, (fresh) => {
      const current = selectDeposit(fresh, depositId, options.account);
      current.stepClaims ??= {};
      current.stepClaims[stepId] = {
        state: 'submitting',
        signatureHash: createHash('sha256').update(signature).digest('hex'),
      };
      current.state = 'pending';
    });
    try {
      await (options.submit ?? jsonRequest)(url.toString(), post.body);
    } catch {
      throw new AgentCliError(
        'NETWORK_ERROR',
        'Signature step outcome is unresolved; reconcile before retrying',
        { outcome: 'unknown', depositId, stepId },
        false,
      );
    }
    let steps: ReturnType<typeof signatureSteps> = [];
    await updateDeposits(options.path, (fresh) => {
      const current = selectDeposit(fresh, depositId, options.account);
      if (!current.completedSteps.includes(step.id))
        current.completedSteps.push(step.id);
      delete current.stepClaims?.[stepId];
      steps = signatureSteps(current);
    });
    return { depositId, steps };
  });
}

function signaturePayload(
  value: unknown,
  context: RelaySignatureContext,
): ValidatedEip712Payload {
  return validateRelaySignaturePayload(value, context);
}
