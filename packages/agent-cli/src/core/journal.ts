import { StringDecoder } from 'node:string_decoder';
import { createHash } from 'node:crypto';
import { open, readFile, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { atomicWrite, privateDirectory, syncDirectory } from './files.js';
import { withFileLock } from './lock.js';
import { AgentCliError } from '../errors/index.js';

export const MAX_JOURNAL_RECORD_BYTES = 1_048_576;
// Read only the final record, even when the journal has years of history.
export async function journalTail(
  path: string,
): Promise<{ size: number; start: number; tail: string; terminated: boolean }> {
  let file;
  try {
    file = await open(path, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return { size: 0, start: 0, tail: '', terminated: true };
    throw error;
  }
  try {
    const { size } = await file.stat();
    if (!size) return { size, start: 0, tail: '', terminated: true };
    const maxLength = Math.min(size, MAX_JOURNAL_RECORD_BYTES + 1);
    let length = Math.min(maxLength, 4096);
    for (;;) {
      const buffer = Buffer.allocUnsafe(length);
      await file.read(buffer, 0, length, size - length);
      const terminated = buffer[length - 1] === 10;
      let end = terminated ? length - 1 : length;
      if (terminated)
        while (end > 0 && (buffer[end - 1] === 10 || buffer[end - 1] === 13))
          end--;
      const newline = end > 0 ? buffer.lastIndexOf(10, end - 1) : -1;
      if ((end > 0 && newline >= 0) || length === maxLength) {
        if (end > 0 && newline < 0 && size > length)
          throw new AgentCliError(
            'CONFIG_INVALID',
            'Journal record exceeds size limit',
            { path },
          );
        return {
          size,
          start: size - length + newline + 1,
          tail:
            end === 0 ? '' : buffer.subarray(newline + 1, end).toString('utf8'),
          terminated,
        };
      }
      length = Math.min(maxLength, length * 16);
    }
  } finally {
    await file.close();
  }
}

// Call under the journal lock, before any reader uses its final record.
export async function repairTornTail(
  path: string,
  now = Date.now(),
): Promise<{
  repaired: boolean;
  quarantine?: string;
  tail: string;
  size: number;
}> {
  const { tail, start, terminated, size } = await journalTail(path);
  if (terminated) return { repaired: false, tail, size };
  let valid = false;
  try {
    JSON.parse(tail);
    valid = tail.length > 0;
  } catch {
    /* quarantine below */
  }
  const quarantine = valid ? undefined : `${path}.corrupt-${now}`;
  if (quarantine) await atomicWrite(quarantine, tail);
  const file = await open(path, 'r+');
  try {
    if (!valid) await file.truncate(start);
    if (valid) {
      await file.write(
        Buffer.from(tail + '\n'),
        0,
        Buffer.byteLength(tail) + 1,
        start,
      );
    }
    await file.sync();
  } finally {
    await file.close();
  }
  const after = valid ? { tail, size: start + Buffer.byteLength(tail) + 1 } : await journalTail(path);
  return {
    repaired: true,
    ...(quarantine ? { quarantine } : {}),
    tail: after.tail,
    size: after.size,
  };
}

export async function appendJournal(path: string, record: unknown) {
  const line = JSON.stringify(record) + '\n';
  if (Buffer.byteLength(line) > MAX_JOURNAL_RECORD_BYTES)
    throw new AgentCliError(
      'CONFIG_INVALID',
      'Journal record exceeds size limit',
    );
  await privateDirectory(dirname(path));
  const file = await open(path, 'a', 0o600);
  try {
    await file.chmod(0o600);
    await file.writeFile(line);
    await file.sync();
  } finally {
    await file.close();
  }
  await syncDirectory(dirname(path));
}

// An indexed append with a durable reservation. If a process dies after append
// but before publishing the index, replay searches only bytes after the saved
// offset. Producers keep the record in an outbox until this returns.
export async function appendOnce<T extends { eventId?: string }>(
  path: string,
  eventId: string,
  make: () => Promise<T>,
  options: { skipRepair?: boolean } = {},
): Promise<T> {
  return withFileLock(path + '.lock', async () => {
    if (!options.skipRepair) await repairTornTail(path);
    const key = createHash('sha256').update(eventId).digest('hex');
    const index = `${path}.index/${key}.json`;
    let reservation: { offset: number; result?: T } | undefined;
    try {
      const parsed: unknown = JSON.parse(await readFile(index, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        throw new AgentCliError(
          'CONFIG_INVALID',
          'Invalid journal reservation',
        );
      reservation = parsed as { offset: number; result?: T };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        if (error instanceof AgentCliError) throw error;
        if (error instanceof SyntaxError)
          throw new AgentCliError(
            'CONFIG_INVALID',
            'Invalid journal reservation',
          );
        throw error;
      }
    }
    if (reservation) {
      if (!Number.isSafeInteger(reservation.offset) || reservation.offset < 0)
        throw new AgentCliError(
          'CONFIG_INVALID',
          'Invalid journal reservation',
        );
      if (reservation.result !== undefined) {
        if (
          !reservation.result ||
          typeof reservation.result !== 'object' ||
          reservation.result.eventId !== eventId ||
          (await stat(path)).size <= reservation.offset
        )
          throw new AgentCliError(
            'CONFIG_INVALID',
            'Journal index does not match its retained record',
          );
        return reservation.result;
      }
      const file = await open(path, 'a+');
      try {
        const size = (await file.stat()).size;
        if (reservation.offset > size)
          throw new AgentCliError(
            'CONFIG_INVALID',
            'Journal was truncated after an append reservation',
          );
        const chunk = Buffer.alloc(
          Math.min(MAX_JOURNAL_RECORD_BYTES + 1, size - reservation.offset),
        );
        let offset = reservation.offset;
        let carry = '';
        const decoder = new StringDecoder('utf8');
        while (offset < size) {
          const { bytesRead } = await file.read(
            chunk,
            0,
            Math.min(chunk.length, size - offset),
            offset,
          );
          if (!bytesRead) break;
          offset += bytesRead;
          const lines = (
            carry + decoder.write(chunk.subarray(0, bytesRead))
          ).split('\n');
          carry = lines.pop()!;
          for (const line of lines.filter(Boolean)) {
            let record: unknown;
            try {
              record = JSON.parse(line);
            } catch {
              throw new AgentCliError(
                'CONFIG_INVALID',
                'Corrupt journal record during replay',
                { path },
              );
            }
            if (
              record &&
              typeof record === 'object' &&
              !Array.isArray(record) &&
              (record as T).eventId === eventId
            ) {
              await atomicWrite(
                index,
                JSON.stringify({ offset: reservation.offset, result: record }),
              );
              return record as T;
            }
          }
        }
      } finally {
        await file.close();
      }
    } else {
      const offset = await stat(path)
        .then((s) => s.size)
        .catch((error) => {
          if (error.code === 'ENOENT') return 0;
          throw error;
        });
      reservation = { offset };
      await atomicWrite(index, JSON.stringify(reservation));
    }
    const record = { ...(await make()), eventId };
    await appendJournal(path, record);
    await atomicWrite(
      index,
      JSON.stringify({ offset: reservation.offset, result: record }),
    );
    return record;
  });
}
