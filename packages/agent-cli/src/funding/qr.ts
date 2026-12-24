import { writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { privateDirectory } from '../core/files.js';
import { AgentCliError } from '../errors/index.js';
export async function renderQr(
  value: string,
  options: {
    enabled?: boolean;
    path?: string;
    stderr?: (value: string) => void;
  } = {},
) {
  if (options.enabled === false) return { qrAscii: null, qrPath: null };
  if (typeof value !== 'string' || value.length === 0)
    throw new AgentCliError('CONFIG_INVALID', 'QR code input cannot be empty');
  const { default: QRCode } = await import('qrcode');
  let qrAscii: string;
  let fileContent: string | Buffer | undefined;
  try {
    const terminalPromise = QRCode.toString(value, {
      type: 'terminal',
      small: true,
    });
    const filePromise = options.path
      ? options.path.endsWith('.svg')
        ? QRCode.toString(value, { type: 'svg' })
        : QRCode.toBuffer(value, { type: 'png' })
      : undefined;
    [qrAscii, fileContent] = await Promise.all([terminalPromise, filePromise]);
  } catch (error) {
    throw new AgentCliError(
      'CONFIG_INVALID',
      error instanceof Error ? error.message : 'Failed to generate QR code',
    );
  }
  (options.stderr ?? ((text) => process.stderr.write(text)))(qrAscii + '\n');
  if (options.path && fileContent !== undefined) {
    try {
      await privateDirectory(dirname(options.path));
      await writeFile(options.path, fileContent, { mode: 0o600 });
    } catch (error) {
      if (error instanceof AgentCliError) throw error;
      throw new AgentCliError(
        'CONFIG_INVALID',
        'Failed to write QR code output file',
      );
    }
  }
  return { qrAscii, qrPath: options.path ?? null };
}
