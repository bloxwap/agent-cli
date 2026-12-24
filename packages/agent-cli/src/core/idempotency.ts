import { randomBytes } from 'node:crypto';

export function newCloid() {
  return `0x${randomBytes(16).toString('hex')}`;
}

export function responseOids(data: unknown): number[] {
  const oids: number[] = [];
  const visit = (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    const record = value as Record<string, unknown>;
    for (const key of ['resting', 'filled'] as const) {
      const status = record[key] as { oid?: unknown } | undefined;
      if (status && typeof status.oid === 'number') oids.push(status.oid);
    }
    for (const child of Object.values(record))
      if (child && typeof child === 'object') visit(child);
  };
  visit(data);
  return oids;
}
