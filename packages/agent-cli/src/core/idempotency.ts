import { randomBytes } from 'node:crypto';

export function newCloid() {
  return `0x${randomBytes(16).toString('hex')}`;
}

export function responseOids(data: unknown): number[] {
  const oids: number[] = [];
  const seen = new WeakSet<object>();
  const visit = (value: unknown, depth: number) => {
    if (!value || typeof value !== 'object' || depth > 64 || seen.has(value))
      return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    const record = value as Record<string, unknown>;
    for (const key of ['resting', 'filled'] as const) {
      const status = record[key] as { oid?: unknown } | undefined;
      if (status && typeof status === 'object' && typeof status.oid === 'number')
        oids.push(status.oid);
    }
    for (const child of Object.values(record))
      if (child && typeof child === 'object') visit(child, depth + 1);
  };
  visit(data, 0);
  return oids;
}
