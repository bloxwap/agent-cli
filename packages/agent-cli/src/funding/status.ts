import {
  readDeposits,
  selectDeposit,
  type DepositAccount,
  updateDeposits,
  type Deposit,
  type DepositState,
} from './store.js';
import { RelayClient, type RelayStatus } from './relay.js';
import { parseUsdc } from './amounts.js';
import { AgentCliError } from '../errors/index.js';
import { hlInfo } from '../core/http.js';

// A quote that nobody funded stays blocking only until this grace after
// expiresAt. In-flight Relay states are not expired.
export const DEPOSIT_EXPIRY_GRACE_MS = 15 * 60 * 1000;
const terminal = new Set<DepositState>([
  'settled',
  'failed',
  'refunded',
  'expired',
  'abandoned',
]);
const started = new Set([
  'success',
  'pending',
  'deposit-confirmed',
  'deposit_confirmed',
  'submitted',
  'failure',
  'failed',
  'depositing',
  'refunded',
]);
export function isTerminalDeposit(state: DepositState) {
  return terminal.has(state);
}
interface LedgerUpdate {
  time: number;
  hash?: string;
  delta?: { type?: string; usdc?: string };
}
function expectedUnits(deposit: Deposit) {
  const out = deposit?.quote?.details?.currencyOut;
  const receivedDecimals = out?.currency?.decimals;
  if (
    !out ||
    typeof out.amount !== 'string' ||
    !/^\d+$/.test(out.amount) ||
    typeof receivedDecimals !== 'number' ||
    !Number.isInteger(receivedDecimals) ||
    receivedDecimals < 0 ||
    receivedDecimals > 30
  )
    return 0n;
  return receivedDecimals <= 8
    ? BigInt(out.amount) * 10n ** BigInt(8 - receivedDecimals)
    : BigInt(out.amount) / 10n ** BigInt(receivedDecimals - 8);
}
export function matchLedgerDeposit(
  deposit: Deposit,
  updates: LedgerUpdate[],
  used: Set<string>,
) {
  if (
    !deposit ||
    typeof deposit !== 'object' ||
    !Array.isArray(deposit.destinationTxHashes) ||
    !deposit.destinationTxHashes.length ||
    !Array.isArray(updates)
  )
    return null;
  const expected = expectedUnits(deposit);
  if (expected <= 0n) return null;
  const destinationHashes = new Set(
    deposit.destinationTxHashes
      .filter((tx): tx is string => typeof tx === 'string')
      .map((tx) => tx.toLowerCase()),
  );
  const ownLedgerHash =
    typeof deposit.ledgerHash === 'string'
      ? deposit.ledgerHash.toLowerCase()
      : undefined;
  for (const update of updates) {
    if (
      !update ||
      typeof update !== 'object' ||
      typeof update.time !== 'number' ||
      !update.delta ||
      typeof update.delta !== 'object' ||
      update.delta.type !== 'deposit' ||
      update.time < deposit.createdAt
    )
      continue;
    const hash =
      typeof update.hash === 'string'
        ? update.hash
        : `${update.time}:${typeof update.delta.usdc === 'string' ? update.delta.usdc : ''}`;
    const lowerHash = hash.toLowerCase();
    if (used.has(lowerHash) && ownLedgerHash !== lowerHash) continue;
    if (!destinationHashes.has(lowerHash)) continue;
    let credit = 0n;
    try {
      credit = parseUsdc(
        typeof update.delta.usdc === 'string' ? update.delta.usdc : '0',
        8,
      );
    } catch {
      continue;
    }
    if (credit >= expected) {
      used.add(lowerHash);
      return { hash, usdc: update.delta.usdc! };
    }
  }
  return null;
}
export function advanceDeposit(
  deposit: Deposit,
  relayStatus: string,
  options: {
    now?: number;
    ledgerCredit?: string | null;
    graceMs?: number;
  } = {},
) {
  if (isTerminalDeposit(deposit.state)) return deposit.state;
  if (relayStatus === 'failure' || relayStatus === 'failed')
    return 'pending' as const;
  if (relayStatus === 'refunded' || relayStatus === 'refund')
    return 'refunded' as const;
  const now = options.now ?? Date.now();
  const grace = options.graceMs ?? DEPOSIT_EXPIRY_GRACE_MS;
  if (relayStatus === 'success') {
    if (options.ledgerCredit && options.ledgerCredit !== '0')
      return 'settled' as const;
    return 'pending' as const;
  }
  if (started.has(relayStatus)) return 'pending' as const;
  if (
    deposit.state === 'awaiting_funds' &&
    !deposit.ledgerHash &&
    !deposit.destinationTxHashes?.length &&
    !Object.keys(deposit.stepClaims ?? {}).length &&
    deposit.completedSteps.length === 0 &&
    deposit.expiresAt + grace < now
  )
    return 'expired' as const;
  return deposit.state;
}
async function defaultLedger(
  network: Deposit['network'],
  recipient: string,
  startTime = 0,
): Promise<LedgerUpdate[]> {
  try {
    return await hlInfo<LedgerUpdate[]>(
      network,
      'userNonFundingLedgerUpdates',
      { user: recipient, startTime },
    );
  } catch {
    return [];
  }
}
export async function pollDeposits(
  network: Deposit['network'],
  recipient: string,
  options: {
    path?: string;
    relay?: RelayClient;
    emit?: (deposit: Deposit) => Promise<void>;
    ledger?: () => Promise<LedgerUpdate[]>;
    now?: number;
  } = {},
) {
  const path = options.path;
  const recipientLower = recipient.toLowerCase();
  const snapshot = (await readDeposits(path)).filter(
    (deposit) =>
      deposit.network === network &&
      deposit.recipient.toLowerCase() === recipientLower,
  );
  const active = snapshot.filter((deposit) => !isTerminalDeposit(deposit.state));
  if (!active.length) {
    if (snapshot.some((deposit) => deposit.pendingEvents?.length))
      await updateDeposits(path, () => {});
    return snapshot;
  }
  const minCreatedAt = active.reduce(
    (min, deposit) => (deposit.createdAt < min ? deposit.createdAt : min),
    active[0].createdAt,
  );
  const relay =
    options.relay ??
    new RelayClient(
      network === 'testnet'
        ? 'https://api.testnets.relay.link'
        : 'https://api.relay.link',
    );
  const [updates, statusEntries] = await Promise.all([
    (options.ledger ?? (() => defaultLedger(network, recipient, minCreatedAt)))(),
    Promise.all(
      active.map(async (deposit): Promise<[string, RelayStatus]> => {
        try {
          return [deposit.id, await relay.status(deposit.id)];
        } catch {
          return [deposit.id, { status: 'unknown' }];
        }
      }),
    ),
  ]);
  const statuses = new Map<string, RelayStatus>(statusEntries);
  const changed: Deposit[] = [];
  const fresh = await updateDeposits(path, (deposits) => {
    // Attribution and uniqueness are decided from current state under one lock.
    const account = deposits.filter(
      (d) =>
        d.network === network && d.recipient.toLowerCase() === recipientLower,
    );
    const used = new Set(
      account.flatMap((d) =>
        d.ledgerHash ? [d.ledgerHash.toLowerCase()] : [],
      ),
    );
    const txOwners = new Map<string, number>();
    for (const deposit of account) {
      const status = statuses.get(deposit.id);
      if (
        status?.txHashes?.length &&
        (status.destinationChainId === undefined ||
          status.destinationChainId === 1337)
      )
        deposit.destinationTxHashes = [
          ...new Set([
            ...(deposit.destinationTxHashes ?? []),
            ...status.txHashes,
          ]),
        ];
      if (deposit.destinationTxHashes?.length) {
        const seenForDeposit = new Set<string>();
        for (const tx of deposit.destinationTxHashes) {
          const lower = tx.toLowerCase();
          if (!seenForDeposit.has(lower)) {
            seenForDeposit.add(lower);
            txOwners.set(lower, (txOwners.get(lower) ?? 0) + 1);
          }
        }
      }
    }
    for (const deposit of account) {
      const status = statuses.get(deposit.id);
      if (!status || isTerminalDeposit(deposit.state)) continue;
      if (
        status.destinationChainId !== undefined &&
        status.destinationChainId !== 1337
      )
        continue;
      // One destination transaction cannot be attributed to competing intents.
      const ambiguous =
        deposit.destinationTxHashes?.some(
          (hash) => txOwners.get(hash.toLowerCase())! > 1,
        ) ?? false;
      const credit = ambiguous
        ? null
        : matchLedgerDeposit(deposit, updates, used);
      if (credit) {
        deposit.ledgerHash = credit.hash;
        deposit.ledgerCredit = credit.usdc;
      }
      const next = advanceDeposit(deposit, status.status, {
        now: options.now,
        ledgerCredit: ambiguous ? null : (deposit.ledgerCredit ?? null),
      });
      if (next !== deposit.state) {
        deposit.state = next;
        changed.push(structuredClone(deposit));
      }
    }
  });
  for (const deposit of changed) await options.emit?.(deposit);
  return fresh.filter(
    (deposit) =>
      deposit.network === network &&
      deposit.recipient.toLowerCase() === recipientLower,
  );
}
export async function assertDepositsSettled(
  network: Deposit['network'],
  recipient: string,
  path?: string,
  now = Date.now(),
) {
  const recipientLower = recipient.toLowerCase();
  const snapshot = await readDeposits(path);
  const hasRelevant = snapshot.some(
    (deposit) =>
      deposit.network === network &&
      deposit.recipient.toLowerCase() === recipientLower &&
      (!isTerminalDeposit(deposit.state) ||
        Boolean(deposit.pendingEvents?.length)),
  );
  if (!hasRelevant) return;
  const deposits = await updateDeposits(path, (list) => {
    for (const deposit of list) {
      if (
        deposit.network !== network ||
        deposit.recipient.toLowerCase() !== recipientLower ||
        isTerminalDeposit(deposit.state)
      )
        continue;
      const next = advanceDeposit(deposit, 'unknown', {
        now,
      });
      if (next === 'expired') deposit.state = next;
    }
  });
  const pending = deposits.filter(
    (deposit) =>
      deposit.network === network &&
      deposit.recipient.toLowerCase() === recipientLower &&
      (deposit.state === 'awaiting_funds' || deposit.state === 'pending'),
  );
  if (pending.length)
    throw new AgentCliError('DEPOSIT_PENDING', 'Wait for deposit settlement', {
      depositIds: pending.map((deposit) => deposit.id),
    });
}
export async function abandonDeposit(
  id: string,
  path?: string,
  account?: DepositAccount,
) {
  await updateDeposits(path, (deposits) => {
    const deposit = selectDeposit(deposits, id, account);
    if (isTerminalDeposit(deposit.state))
      throw new AgentCliError('CONFIG_INVALID', 'Deposit is already terminal', {
        state: deposit.state,
      });
    deposit.state = 'abandoned';
  });
  return { depositId: id, state: 'abandoned' as const };
}
