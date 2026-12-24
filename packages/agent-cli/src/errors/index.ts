import { redact } from '../core/logger.js';
import { modeFields, type Mode } from '../core/mode.js';
export const errorDefaults = {
  INSUFFICIENT_MARGIN: false,
  POLICY_REJECTED: false,
  AGENT_EXPIRED: false,
  AGENT_NOT_APPROVED: false,
  DEPOSIT_PENDING: true,
  NONCE_COLLISION: true,
  RATE_LIMIT: true,
  INVALID_SIZE: false,
  INVALID_PRICE: false,
  UNKNOWN_MARKET: false,
  ORDER_NOT_FOUND: false,
  RUNNER_NOT_RUNNING: true,
  CONFIG_INVALID: false,
  NETWORK_ERROR: true,
  UPSTREAM_ERROR: false,
  INTERNAL: false,
} as const;
export type ErrorCode = keyof typeof errorDefaults;
export class AgentCliError extends Error {
  readonly retryable: boolean;
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details: unknown = null,
    retryable = errorDefaults[code] as boolean,
  ) {
    super(message);
    this.name = 'AgentCliError';
    this.retryable = retryable;
  }
  toJSON(mode: Mode = 'live') {
    return {
      ok: false as const,
      code: this.code,
      message: String(redact(this.message)),
      retryable: this.retryable,
      details: redact(this.details),
      ...modeFields(mode),
    };
  }
  get exitCode() {
    return this.code === 'CONFIG_INVALID' ? 2 : this.retryable ? 75 : 1;
  }
}
function safeStringifyError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  if (
    typeof error === 'number' ||
    typeof error === 'boolean' ||
    typeof error === 'bigint' ||
    error === null ||
    error === undefined
  )
    return String(error);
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
    return 'Unknown error';
  }
}
export function normalizeError(error: unknown): AgentCliError {
  return error instanceof AgentCliError
    ? error
    : new AgentCliError('INTERNAL', safeStringifyError(error));
}
export const success = <T>(data: T, mode: Mode = 'live') => ({
  ok: true as const,
  data,
  ...modeFields(mode),
});
