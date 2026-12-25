import { AgentCliError, type ErrorCode } from './index.js';
import { redact } from '../core/logger.js';

const INVALID_JSON_RE = /Invalid JSON response/i;
const FETCH_NETWORK_RE = /fetch|network/i;
const SOCKET_NETWORK_RE =
  /ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|timed out|request aborted/i;
const ERROR_PATTERNS: readonly [
  RegExp,
  ErrorCode,
  { nonceRejected?: boolean }?,
][] = [
  [/429|rate.?limit|too many requests/i, 'RATE_LIMIT'],
  [
    /nonce.*(too old|expired|invalid)|invalid nonce|stale nonce/i,
    'UPSTREAM_ERROR',
    { nonceRejected: true },
  ],
  [/nonce already used|duplicate.*timestamp|nonce.*used/i, 'NONCE_COLLISION'],
  [/insufficient.*margin|margin.*insufficient/i, 'INSUFFICIENT_MARGIN'],
  [
    /minimum.*(size|value)|min.*notional|invalid.*size|too small/i,
    'INVALID_SIZE',
  ],
  [/tick|invalid.*price/i, 'INVALID_PRICE'],
  [
    /user or api wallet .*does not exist|api wallet .*does not exist/i,
    'AGENT_NOT_APPROVED',
  ],
  [/agent.*expired|expired.*agent/i, 'AGENT_EXPIRED'],
  [/agent.*not.*approved|not.*authorized/i, 'AGENT_NOT_APPROVED'],
  [/policy|not allowed|denied/i, 'POLICY_REJECTED'],
  [
    /order.*not.*found|never placed|already canceled|does not exist/i,
    'ORDER_NOT_FOUND',
  ],
];

function isErrorNamed(error: unknown, name: string): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === name) return true;
  let proto = Object.getPrototypeOf(error) as {
    constructor?: { name?: string };
  } | null;
  while (proto && proto !== Error.prototype) {
    if (proto.constructor?.name === name) return true;
    proto = Object.getPrototypeOf(proto);
  }
  return false;
}

function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  if (error === undefined) return 'Unknown upstream error';
  if (typeof error === 'symbol') return error.toString();
  try {
    const serialized = JSON.stringify(error, (_key, value) =>
      typeof value === 'bigint' ? value.toString() : value,
    );
    if (serialized !== undefined) return serialized;
  } catch {
    // Fall through for circular structures.
  }
  try {
    return Object.prototype.toString.call(error);
  } catch {
    return 'Unknown upstream error';
  }
}
function map(error: unknown, service: string): AgentCliError {
  if (error instanceof AgentCliError) return error;
  const message = String(redact(describe(error)));
  if (isErrorNamed(error, 'HttpRateLimitError'))
    return new AgentCliError('RATE_LIMIT', message);
  const rawStatus =
    error && typeof error === 'object'
      ? (error as { status?: unknown }).status
      : undefined;
  const status =
    typeof rawStatus === 'number' && Number.isFinite(rawStatus)
      ? rawStatus
      : undefined;
  if (
    isErrorNamed(error, 'TransportError') &&
    (!isErrorNamed(error, 'HttpRequestError') ||
      !status ||
      status >= 500 ||
      INVALID_JSON_RE.test(message))
  )
    return mapNetworkError(error);
  if (
    (error instanceof TypeError && FETCH_NETWORK_RE.test(message)) ||
    SOCKET_NETWORK_RE.test(message)
  )
    return mapNetworkError(error);
  let code: ErrorCode = 'UPSTREAM_ERROR';
  let nonceRejected = false;
  for (const [pattern, candidate, flags] of ERROR_PATTERNS)
    if (pattern.test(message)) {
      code = candidate;
      nonceRejected = flags?.nonceRejected ?? false;
      break;
    }
  return new AgentCliError(
    code,
    message,
    redact({
      service,
      upstream: error instanceof Error ? { message: error.message } : error,
      ...(nonceRejected ? { nonceRejected: true } : {}),
    }),
    nonceRejected ? false : undefined,
  );
}
export const mapHyperliquidError = (error: unknown) =>
  map(error, 'hyperliquid');
export const mapRelayError = (error: unknown) => map(error, 'relay');
export const mapNetworkError = (error: unknown) =>
  new AgentCliError(
    'NETWORK_ERROR',
    String(redact(describe(error))),
    redact({ service: 'network', upstream: describe(error) }),
  );
