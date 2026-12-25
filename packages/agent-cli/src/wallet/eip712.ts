import { keccak_256 } from '@noble/hashes/sha3.js';

interface TypedDataField {
  readonly name: string;
  readonly type: string;
}

type TypedDataTypes = Record<string, readonly TypedDataField[]>;

export interface TypedDataParams {
  domain?: Record<string, unknown>;
  types: TypedDataTypes;
  primaryType: string;
  message?: Record<string, unknown>;
}

const utf8Encoder = new TextEncoder();
const HEX_BYTES = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, '0'),
);
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const INTEGER_RE = /^(u?int)(8|16|24|32|40|48|56|64|72|80|88|96|104|112|120|128|136|144|152|160|168|176|184|192|200|208|216|224|232|240|248|256)$/;
const BYTES_RE = /^bytes([1-9]|[12]\d|3[0-2])?$/;
const STRUCT_NAME_RE = /^[A-Za-z0-9_$:]+$/;
const FIELD_NAME_RE = /^[A-Za-z0-9_$]+$/;
const RESERVED_STRUCT_RE = /^(?:address|bool|string|(?:u?int|bytes)[0-9]*)$/;
const MAX_STRUCT_DEPTH = 64;
const MAX_ARRAY_LENGTH = 100_000;
const TWO_256 = 1n << 256n;

export function bytesToHex(bytes: Uint8Array): `0x${string}` {
  if (!(bytes instanceof Uint8Array)) throw new Error('Expected Uint8Array');
  let out = '0x';
  for (let i = 0; i < bytes.length; i++) out += HEX_BYTES[bytes[i]];
  return out as `0x${string}`;
}

export function hexToBytes(hex: string): Uint8Array {
  if (
    typeof hex !== 'string' ||
    !hex.startsWith('0x') ||
    (hex.length & 1) !== 0
  )
    throw new Error('Invalid hex string');
  const len = (hex.length - 2) >> 1;
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    const hi = hexNibble(hex.charCodeAt(2 + i * 2));
    const lo = hexNibble(hex.charCodeAt(3 + i * 2));
    if (hi < 0 || lo < 0) throw new Error('Invalid hex character');
    out[i] = (hi << 4) | lo;
  }
  return out;
}

function hexNibble(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

export function checksumAddress(address: string): `0x${string}` {
  if (typeof address !== 'string' || !ADDRESS_RE.test(address))
    throw new Error('Invalid address');
  const lower = address.slice(2).toLowerCase();
  const hash = keccak_256(utf8Encoder.encode(lower));
  let out = '0x';
  for (let i = 0; i < 40; i++) {
    const ch = lower[i];
    const nibble = (i & 1) === 0 ? hash[i >> 1] >> 4 : hash[i >> 1] & 0x0f;
    out += ch >= 'a' && ch <= 'f' && nibble >= 8 ? ch.toUpperCase() : ch;
  }
  return out as `0x${string}`;
}

export function publicKeyToAddress(uncompressed: Uint8Array): `0x${string}` {
  if (
    !(uncompressed instanceof Uint8Array) ||
    uncompressed.length !== 65 ||
    uncompressed[0] !== 0x04
  )
    throw new Error('Expected 65-byte uncompressed public key');
  const digest = keccak_256(uncompressed.subarray(1));
  return checksumAddress(bytesToHex(digest.subarray(12)));
}

function isStrictAddress(address: string): boolean {
  if (!ADDRESS_RE.test(address)) return false;
  return (
    address.toLowerCase() === address || checksumAddress(address) === address
  );
}

function stripArraySuffix(type: string): string {
  let end = type.length;
  let dims = 0;
  while (end > 0 && type[end - 1] === ']') {
    const start = type.lastIndexOf('[', end - 2);
    if (start === -1) break;
    const lenStr = type.slice(start + 1, end - 1);
    if (!/^(?:[1-9][0-9]*)?$/.test(lenStr)) break;
    if (++dims > MAX_STRUCT_DEPTH)
      throw new Error('EIP-712 nesting depth exceeded');
    end = start;
  }
  return type.slice(0, end);
}

function isSolidityType(type: string): boolean {
  return (
    type === 'address' ||
    type === 'bool' ||
    type === 'string' ||
    BYTES_RE.test(type) ||
    INTEGER_RE.test(type)
  );
}

function getTypesForDomain(domain: Record<string, unknown>): TypedDataField[] {
  const fields: TypedDataField[] = [];
  if (domain.name != null) fields.push({ name: 'name', type: 'string' });
  if (domain.version != null) fields.push({ name: 'version', type: 'string' });
  if (domain.chainId != null) fields.push({ name: 'chainId', type: 'uint256' });
  if (domain.verifyingContract != null)
    fields.push({ name: 'verifyingContract', type: 'address' });
  if (domain.salt != null) fields.push({ name: 'salt', type: 'bytes32' });
  return fields;
}

function validateTypes(types: TypedDataTypes): void {
  for (const name of Object.keys(types)) {
    if (!STRUCT_NAME_RE.test(name) || RESERVED_STRUCT_RE.test(name))
      throw new Error(`Invalid EIP-712 struct type: ${name}`);
    const fields = types[name];
    if (!Array.isArray(fields))
      throw new Error(`Invalid EIP-712 fields for ${name}`);
    for (const field of fields) {
      if (
        !field ||
        typeof field !== 'object' ||
        Array.isArray(field) ||
        typeof field.name !== 'string' ||
        !FIELD_NAME_RE.test(field.name) ||
        typeof field.type !== 'string' ||
        !field.type
      )
        throw new Error(`Invalid EIP-712 field in ${name}`);
      const base = stripArraySuffix(field.type);
      if (base === 'int' || base === 'uint')
        throw new Error(`Invalid EIP-712 type: ${field.type}`);
      if (!Object.hasOwn(types, base) && !isSolidityType(base))
        throw new Error(`Invalid EIP-712 type: ${field.type}`);
    }
  }
}

function collectDependencies(
  primaryType: string,
  types: TypedDataTypes,
  results = new Set<string>(),
  depth = 0,
): Set<string> {
  if (depth > MAX_STRUCT_DEPTH)
    throw new Error('EIP-712 nesting depth exceeded');
  const base = stripArraySuffix(primaryType);
  if (results.has(base) || !Object.hasOwn(types, base)) return results;
  results.add(base);
  for (const field of types[base]) {
    collectDependencies(field.type, types, results, depth + 1);
  }
  return results;
}

function encodeType(primaryType: string, types: TypedDataTypes): string {
  const deps = collectDependencies(primaryType, types);
  deps.delete(primaryType);
  const ordered = [primaryType, ...Array.from(deps).sort()];
  let out = '';
  for (const type of ordered) {
    const fields = types[type];
    out += `${type}(${fields.map((f) => `${f.type} ${f.name}`).join(',')})`;
  }
  return out;
}

function parseBigIntValue(value: unknown): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value))
      throw new Error(`Unsafe integer value: ${value}`);
    return BigInt(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length <= 100 && /^(?:0x[0-9a-fA-F]+|-?\d+)$/.test(trimmed))
      return BigInt(trimmed);
  }
  throw new Error('Invalid integer value');
}

function encodeInteger(
  value: unknown,
  signed: boolean,
  bits: number,
): Uint8Array {
  const n = parseBigIntValue(value);
  if (signed) {
    const limit = 1n << BigInt(bits - 1);
    if (n < -limit || n >= limit)
      throw new Error(`Signed int${bits} out of range`);
  } else {
    const limit = 1n << BigInt(bits);
    if (n < 0n || n >= limit)
      throw new Error(`Unsigned uint${bits} out of range`);
  }
  let encoded = n < 0n ? TWO_256 + n : n;
  const out = new Uint8Array(32);
  for (let i = 31; i >= 0 && encoded > 0n; i--) {
    out[i] = Number(encoded & 0xffn);
    encoded >>= 8n;
  }
  return out;
}

function toRawBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (typeof value === 'string') return hexToBytes(value);
  throw new Error('Expected hex string or Uint8Array');
}

function encodeValue(
  type: string,
  value: unknown,
  types: TypedDataTypes,
  typeHashes: Map<string, Uint8Array>,
  depth: number,
): Uint8Array {
  if (depth > MAX_STRUCT_DEPTH)
    throw new Error('EIP-712 nesting depth exceeded');
  if (Object.hasOwn(types, type)) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error(`Expected struct object for ${type}`);
    return hashStruct(
      type,
      value as Record<string, unknown>,
      types,
      typeHashes,
      depth + 1,
    );
  }
  if (type.endsWith(']')) {
    const idx = type.lastIndexOf('[');
    const itemType = type.slice(0, idx);
    const lenStr = type.slice(idx + 1, -1);
    if (!Array.isArray(value)) throw new Error(`Expected array for ${type}`);
    if (value.length > MAX_ARRAY_LENGTH)
      throw new Error(`Array length exceeds limit for ${type}`);
    if (lenStr !== '' && value.length !== Number.parseInt(lenStr, 10))
      throw new Error(`Array length mismatch for ${type}`);
    const encoded = new Uint8Array(value.length * 32);
    for (let i = 0; i < value.length; i++) {
      encoded.set(
        encodeValue(itemType, value[i], types, typeHashes, depth + 1),
        i * 32,
      );
    }
    return keccak_256(encoded);
  }
  if (type === 'string') {
    if (typeof value !== 'string') throw new Error('Expected string');
    return keccak_256(utf8Encoder.encode(value));
  }
  if (type === 'bytes') {
    return keccak_256(toRawBytes(value));
  }
  if (type === 'bool') {
    if (typeof value !== 'boolean') throw new Error('Expected boolean');
    const out = new Uint8Array(32);
    out[31] = value ? 1 : 0;
    return out;
  }
  if (type === 'address') {
    if (typeof value !== 'string' || !isStrictAddress(value))
      throw new Error(`Invalid address: ${String(value)}`);
    const out = new Uint8Array(32);
    out.set(hexToBytes(value), 12);
    return out;
  }
  const intMatch = INTEGER_RE.exec(type);
  if (intMatch) {
    return encodeInteger(
      value,
      intMatch[1] === 'int',
      Number.parseInt(intMatch[2], 10),
    );
  }
  const bytesMatch = BYTES_RE.exec(type);
  if (bytesMatch && bytesMatch[1]) {
    const expected = Number.parseInt(bytesMatch[1], 10);
    const raw = toRawBytes(value);
    if (raw.length !== expected)
      throw new Error(`Expected ${expected} bytes for ${type}`);
    const out = new Uint8Array(32);
    out.set(raw, 0);
    return out;
  }
  throw new Error(`Unsupported EIP-712 type: ${type}`);
}

function hashStruct(
  primaryType: string,
  data: Record<string, unknown>,
  types: TypedDataTypes,
  typeHashes: Map<string, Uint8Array>,
  depth = 0,
): Uint8Array {
  if (depth > MAX_STRUCT_DEPTH)
    throw new Error('EIP-712 nesting depth exceeded');
  if (!Object.hasOwn(types, primaryType))
    throw new Error(`Unknown EIP-712 primaryType: ${primaryType}`);
  const fields = types[primaryType];
  let typeHash = typeHashes.get(primaryType);
  if (!typeHash) {
    typeHash = keccak_256(utf8Encoder.encode(encodeType(primaryType, types)));
    typeHashes.set(primaryType, typeHash);
  }
  const encoded = new Uint8Array((1 + fields.length) * 32);
  encoded.set(typeHash, 0);
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    const fieldValue = Object.hasOwn(data, field.name)
      ? data[field.name]
      : undefined;
    encoded.set(
      encodeValue(field.type, fieldValue, types, typeHashes, depth),
      (i + 1) * 32,
    );
  }
  return keccak_256(encoded);
}

export function hashTypedData(params: TypedDataParams): Uint8Array {
  if (!params || typeof params !== 'object' || Array.isArray(params))
    throw new Error('Invalid EIP-712 parameters');
  const domain = params.domain ?? {};
  if (typeof domain !== 'object' || Array.isArray(domain))
    throw new Error('Invalid EIP-712 domain');
  if (
    !params.types ||
    typeof params.types !== 'object' ||
    Array.isArray(params.types)
  )
    throw new Error('Invalid EIP-712 types');
  if (typeof params.primaryType !== 'string' || !params.primaryType)
    throw new Error('Invalid EIP-712 primaryType');
  const types: TypedDataTypes = Object.assign(Object.create(null), {
    EIP712Domain: getTypesForDomain(domain),
    ...params.types,
  });
  validateTypes(types);
  const typeHashes = new Map<string, Uint8Array>();
  const domainHash = hashStruct('EIP712Domain', domain, types, typeHashes);
  if (params.primaryType === 'EIP712Domain') {
    const payload = new Uint8Array(34);
    payload[0] = 0x19;
    payload[1] = 0x01;
    payload.set(domainHash, 2);
    return keccak_256(payload);
  }
  if (
    !params.message ||
    typeof params.message !== 'object' ||
    Array.isArray(params.message)
  )
    throw new Error('Invalid EIP-712 message');
  const messageHash = hashStruct(
    params.primaryType,
    params.message,
    types,
    typeHashes,
  );
  const payload = new Uint8Array(66);
  payload[0] = 0x19;
  payload[1] = 0x01;
  payload.set(domainHash, 2);
  payload.set(messageHash, 34);
  return keccak_256(payload);
}
