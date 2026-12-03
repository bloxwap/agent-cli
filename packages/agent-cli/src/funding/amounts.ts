import { AgentCliError } from '../errors/index.js';

const POW10: readonly bigint[] = Array.from(
  { length: 31 },
  (_, index) => 10n ** BigInt(index),
);
const DECIMAL_RE = /^-?\d+(\.\d+)?$/;
const TRAILING_ZEROS_RE = /0+$/;
const EXPONENT_RE = /[eE]/;

function checkDecimals(decimals: number) {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 30)
    throw new RangeError('Invalid decimals');
}
export function parseUsdc(value: string, decimals: number): bigint {
  checkDecimals(decimals);
  if (!DECIMAL_RE.test(value))
    throw new AgentCliError(
      'INVALID_SIZE',
      'Expected nonnegative decimal string',
    );
  const negative = value.charCodeAt(0) === 45;
  const start = negative ? 1 : 0;
  const dot = value.indexOf('.', start);
  const scale = POW10[decimals];
  let units: bigint;
  if (dot < 0) {
    units = BigInt(start ? value.slice(1) : value) * scale;
  } else {
    const fracLen = value.length - dot - 1;
    if (fracLen > decimals)
      throw new AgentCliError('INVALID_SIZE', 'Too many decimal places');
    const whole = BigInt(value.slice(start, dot));
    const frac = BigInt(value.slice(dot + 1)) * POW10[decimals - fracLen];
    units = whole * scale + frac;
  }
  return negative ? -units : units;
}
export function formatUsdc(value: bigint, decimals: number): string {
  checkDecimals(decimals);
  const negative = value < 0n;
  const absolute = negative ? -value : value;
  const scale = POW10[decimals];
  const remainder = absolute % scale;
  if (remainder === 0n) return `${negative ? '-' : ''}${absolute / scale}`;
  const fraction = remainder
    .toString()
    .padStart(decimals, '0')
    .replace(TRAILING_ZEROS_RE, '');
  return `${negative ? '-' : ''}${absolute / scale}.${fraction}`;
}
export const toHyperCore = (evm: bigint) => evm * 100n;
export function fromHyperCore(core: bigint) {
  if (core % 100n !== 0n)
    throw new AgentCliError(
      'INVALID_SIZE',
      'Conversion would lose HyperCore precision',
    );
  return core / 100n;
}

// Expand finite JS numbers without scientific notation before exact parsing.
export function decimalNumber(value: number): string {
  if (!Number.isFinite(value))
    throw new AgentCliError('CONFIG_INVALID', 'Expected finite decimal');
  const text = String(value);
  if (!EXPONENT_RE.test(text)) return text;
  const [coefficient, exponent] = text.toLowerCase().split('e');
  const negative = coefficient.startsWith('-');
  const [whole, fraction = ''] = coefficient.replace('-', '').split('.');
  const digits = whole + fraction;
  const point = whole.length + Number(exponent);
  return (
    (negative ? '-' : '') +
    (point <= 0
      ? '0.' + '0'.repeat(-point) + digits
      : point >= digits.length
        ? digits + '0'.repeat(point - digits.length)
        : digits.slice(0, point) + '.' + digits.slice(point))
  );
}
