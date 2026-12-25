import { AgentCliError } from '../errors/index.js';

export interface RelaySignatureContext {
  originChainId?: number;
  originCurrency?: string;
  amount?: string;
  recipient?: string;
}

export interface ValidatedEip712Payload {
  domain: Record<string, unknown>;
  types: Record<string, readonly { name: string; type: string }[]>;
  primaryType: string;
  message: Record<string, unknown>;
}

const DENIED_DOMAIN_NAMES = new Set([
  'hyperliquidsigntransaction',
  'exchange',
]);
const HYPERLIQUID_TYPE_RE = /^hyperliquid(?:transaction)?:/i;
const EVM_ADDRESS_RE = /^0x[0-9a-f]{40}$/i;
const MAX_SAFE_PERMIT_AMOUNT = (1n << 255n) - 1n;
const TOKEN_PERMIT_TYPES = new Set([
  'Permit',
  'TransferWithAuthorization',
  'ReceiveWithAuthorization',
  'PermitWithAuthorization',
]);
const PERMIT2_TRANSFER_TYPES = new Set([
  'PermitTransferFrom',
  'PermitWitnessTransferFrom',
]);
const PERMIT2_BATCH_TRANSFER_TYPES = new Set(['PermitBatchTransferFrom']);
const PERMIT2_SINGLE_TYPES = new Set(['PermitSingle']);
const PERMIT2_BATCH_TYPES = new Set(['PermitBatch']);
const ALLOWED_POST_PATH_RE = /^\/(?:execute(?:\/|$)|authorize(?:\/|$))/;
const ALLOWED_CHECK_PATH_RE = /^\/intents\/status(?:\/|$)/;
const FORBIDDEN_TYPE_NAMES = new Set(['__proto__', 'constructor', 'prototype']);
const STANDARD_DOMAIN_FIELDS: readonly { name: string; type: string }[] = [
  { name: 'name', type: 'string' },
  { name: 'version', type: 'string' },
  { name: 'chainId', type: 'uint256' },
  { name: 'verifyingContract', type: 'address' },
  { name: 'salt', type: 'bytes32' },
];

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseChainId(value: unknown): number | null {
  if (typeof value === 'number')
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
    }
    if (/^0x[0-9a-f]+$/i.test(trimmed)) {
      const parsed = Number.parseInt(trimmed, 16);
      return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
    }
  }
  return null;
}

function parseUint(value: unknown, label: string): bigint {
  if (typeof value === 'bigint') {
    if (value < 0n)
      throw new AgentCliError(
        'POLICY_REJECTED',
        `Invalid negative funding signature ${label}`,
      );
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0)
      throw new AgentCliError(
        'POLICY_REJECTED',
        `Invalid numeric funding signature ${label}`,
      );
    return BigInt(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed) || /^0x[0-9a-f]+$/i.test(trimmed))
      return BigInt(trimmed);
  }
  throw new AgentCliError(
    'POLICY_REJECTED',
    `Invalid funding signature ${label}`,
  );
}

function assertBoundedAmount(
  value: unknown,
  maxAmount: bigint | undefined,
  label: string,
) {
  const parsed = parseUint(value, label);
  if (parsed <= 0n || parsed > MAX_SAFE_PERMIT_AMOUNT)
    throw new AgentCliError(
      'POLICY_REJECTED',
      `Funding signature ${label} exceeds safe bounds`,
    );
  if (maxAmount !== undefined && parsed > maxAmount)
    throw new AgentCliError(
      'POLICY_REJECTED',
      `Funding signature ${label} exceeds quoted deposit amount`,
    );
}

function assertTokenMatches(
  token: unknown,
  originCurrency: string | undefined,
  label: string,
) {
  if (!originCurrency || !EVM_ADDRESS_RE.test(originCurrency)) return;
  if (
    typeof token !== 'string' ||
    !EVM_ADDRESS_RE.test(token) ||
    token.toLowerCase() !== originCurrency.toLowerCase()
  )
    throw new AgentCliError(
      'POLICY_REJECTED',
      `Funding signature ${label} does not match quoted origin token`,
    );
}

function assertPermitDetails(
  entry: unknown,
  originCurrency: string | undefined,
  maxAmount: bigint | undefined,
  label: string,
) {
  if (!isPlainRecord(entry))
    throw new AgentCliError(
      'POLICY_REJECTED',
      `Funding signature missing ${label} bounds`,
    );
  assertTokenMatches(entry.token, originCurrency, `${label}.token`);
  assertBoundedAmount(entry.amount, maxAmount, `${label}.amount`);
}

export function validateRelaySignaturePayload(
  value: unknown,
  context: RelaySignatureContext = {},
): ValidatedEip712Payload {
  if (!isPlainRecord(value) || value.signatureKind !== 'eip712')
    throw new AgentCliError(
      'POLICY_REJECTED',
      'Funding signature step must use EIP-712 typed data',
    );
  const { domain, types, primaryType } = value;
  const message = value.message ?? value.value;
  if (
    !isPlainRecord(domain) ||
    !isPlainRecord(types) ||
    typeof primaryType !== 'string' ||
    !primaryType.trim() ||
    primaryType === 'EIP712Domain' ||
    !isPlainRecord(message)
  )
    throw new AgentCliError(
      'POLICY_REJECTED',
      'Funding signature EIP-712 payload is incomplete',
    );

  const normalizedTypes: Record<string, { name: string; type: string }[]> = {};
  for (const [typeName, fields] of Object.entries(types)) {
    if (FORBIDDEN_TYPE_NAMES.has(typeName))
      throw new AgentCliError(
        'POLICY_REJECTED',
        'Funding signature EIP-712 contains forbidden type name',
      );
    if (
      HYPERLIQUID_TYPE_RE.test(typeName) ||
      typeName.toLowerCase().includes('hyperliquid')
    )
      throw new AgentCliError(
        'POLICY_REJECTED',
        'Refusing untrusted Hyperliquid signing payload from Relay',
      );
    if (!Array.isArray(fields))
      throw new AgentCliError(
        'POLICY_REJECTED',
        'Funding signature EIP-712 types must map to field arrays',
      );
    Object.defineProperty(normalizedTypes, typeName, {
      value: fields.map((field) => {
        if (
          !isPlainRecord(field) ||
          typeof field.name !== 'string' ||
          !field.name ||
          typeof field.type !== 'string' ||
          !field.type
        )
          throw new AgentCliError(
            'POLICY_REJECTED',
            'Funding signature EIP-712 type field is invalid',
          );
        return { name: field.name, type: field.type };
      }),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  if (!Object.prototype.hasOwnProperty.call(normalizedTypes, primaryType))
    throw new AgentCliError(
      'POLICY_REJECTED',
      'Funding signature primaryType is missing from types',
    );
  if (Object.prototype.hasOwnProperty.call(normalizedTypes, 'EIP712Domain')) {
    const expectedDomain = STANDARD_DOMAIN_FIELDS.filter(
      (f) => Object.hasOwn(domain, f.name) && domain[f.name] != null,
    );
    const actualDomain = normalizedTypes.EIP712Domain;
    const matches =
      actualDomain.length === expectedDomain.length &&
      expectedDomain.every(
        (exp, i) =>
          actualDomain[i]?.name === exp.name &&
          actualDomain[i]?.type === exp.type,
      );
    if (!matches)
      throw new AgentCliError(
        'POLICY_REJECTED',
        'Funding signature EIP712Domain does not match domain fields',
      );
  }

  const domainName =
    typeof domain.name === 'string' ? domain.name.trim().toLowerCase() : '';
  if (
    DENIED_DOMAIN_NAMES.has(domainName) ||
    domainName.includes('hyperliquid') ||
    HYPERLIQUID_TYPE_RE.test(primaryType) ||
    primaryType.toLowerCase().includes('hyperliquid')
  )
    throw new AgentCliError(
      'POLICY_REJECTED',
      'Refusing untrusted Hyperliquid or custody signing payload from Relay',
    );

  const chainId = parseChainId(domain.chainId);
  if (chainId === null || chainId === 1337)
    throw new AgentCliError(
      'POLICY_REJECTED',
      'Funding signature EIP-712 domain chainId is missing or forbidden',
    );
  if (
    context.originChainId === undefined ||
    chainId !== context.originChainId
  )
    throw new AgentCliError(
      'POLICY_REJECTED',
      'Funding signature EIP-712 domain chainId does not match originChainId',
      { expected: context.originChainId ?? null, actual: chainId },
    );

  const maxAmount =
    context.amount !== undefined
      ? parseUint(context.amount, 'quoted amount')
      : undefined;

  if (TOKEN_PERMIT_TYPES.has(primaryType)) {
    assertTokenMatches(
      domain.verifyingContract,
      context.originCurrency,
      'verifyingContract',
    );
    const permitAmount = message.value ?? message.amount;
    if (permitAmount === undefined)
      throw new AgentCliError(
        'POLICY_REJECTED',
        'Permit funding signature is missing a bounded amount',
      );
    assertBoundedAmount(permitAmount, maxAmount, 'permit amount');
  } else if (PERMIT2_TRANSFER_TYPES.has(primaryType)) {
    assertPermitDetails(
      message.permitted,
      context.originCurrency,
      maxAmount,
      'permitted',
    );
  } else if (PERMIT2_BATCH_TRANSFER_TYPES.has(primaryType)) {
    if (!Array.isArray(message.permitted) || message.permitted.length !== 1)
      throw new AgentCliError(
        'POLICY_REJECTED',
        'Batch permit funding signatures must authorize exactly one quoted token',
      );
    assertPermitDetails(
      message.permitted[0],
      context.originCurrency,
      maxAmount,
      'permitted[0]',
    );
  } else if (PERMIT2_SINGLE_TYPES.has(primaryType)) {
    assertPermitDetails(
      message.details,
      context.originCurrency,
      maxAmount,
      'details',
    );
  } else if (PERMIT2_BATCH_TYPES.has(primaryType)) {
    if (!Array.isArray(message.details) || message.details.length !== 1)
      throw new AgentCliError(
        'POLICY_REJECTED',
        'Batch permit funding signatures must authorize exactly one quoted token',
      );
    assertPermitDetails(
      message.details[0],
      context.originCurrency,
      maxAmount,
      'details[0]',
    );
  }

  if (message.value !== undefined)
    assertBoundedAmount(message.value, maxAmount, 'value');
  if (message.amount !== undefined)
    assertBoundedAmount(message.amount, maxAmount, 'amount');
  if (typeof message.token === 'string' && EVM_ADDRESS_RE.test(message.token))
    assertTokenMatches(message.token, context.originCurrency, 'token');
  if (
    typeof message.currency === 'string' &&
    EVM_ADDRESS_RE.test(message.currency)
  )
    assertTokenMatches(message.currency, context.originCurrency, 'currency');
  if (context.recipient) {
    for (const key of ['owner', 'from'] as const) {
      const addr = message[key];
      if (
        typeof addr === 'string' &&
        EVM_ADDRESS_RE.test(addr) &&
        addr.toLowerCase() !== context.recipient.toLowerCase()
      )
        throw new AgentCliError(
          'POLICY_REJECTED',
          `Funding signature ${key} does not match deposit recipient`,
        );
    }
  }

  return {
    domain,
    types: normalizedTypes,
    primaryType,
    message,
  };
}

export function validateRelayEndpoint(
  endpoint: unknown,
  base: string,
  kind: 'post' | 'check',
): URL {
  const rejectMessage =
    kind === 'post'
      ? 'Untrusted signature destination'
      : 'Untrusted signature status destination';
  let baseOrigin: string;
  try {
    baseOrigin = new URL(base).origin;
  } catch {
    throw new AgentCliError('POLICY_REJECTED', rejectMessage);
  }
  if (
    typeof endpoint !== 'string' ||
    !endpoint.startsWith('/') ||
    endpoint.startsWith('//')
  ) {
    if (kind === 'post')
      throw new AgentCliError(
        'UPSTREAM_ERROR',
        'Invalid signature submission endpoint',
      );
    throw new AgentCliError('POLICY_REJECTED', rejectMessage);
  }
  if (
    endpoint.includes('\\') ||
    /[\u0000-\u001f\u007f]/.test(endpoint)
  )
    throw new AgentCliError('POLICY_REJECTED', rejectMessage);
  const rawPath = endpoint.split(/[?#]/, 1)[0];
  if (/%2e|%2f|%5c/i.test(rawPath))
    throw new AgentCliError('POLICY_REJECTED', rejectMessage);
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    throw new AgentCliError('POLICY_REJECTED', rejectMessage);
  }
  if (
    decodedPath.includes('\\') ||
    /[\u0000-\u001f\u007f]/.test(decodedPath)
  )
    throw new AgentCliError('POLICY_REJECTED', rejectMessage);
  const segments = decodedPath.split('/');
  if (segments.includes('..') || segments.includes('.'))
    throw new AgentCliError('POLICY_REJECTED', rejectMessage);
  let url: URL;
  try {
    url = new URL(endpoint, base);
  } catch {
    throw new AgentCliError('POLICY_REJECTED', rejectMessage);
  }
  if (url.origin !== baseOrigin)
    throw new AgentCliError('POLICY_REJECTED', rejectMessage);
  const allowed =
    kind === 'post' ? ALLOWED_POST_PATH_RE : ALLOWED_CHECK_PATH_RE;
  if (!allowed.test(url.pathname))
    throw new AgentCliError('POLICY_REJECTED', rejectMessage);
  return url;
}
