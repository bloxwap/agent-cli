import { writeFile } from 'node:fs/promises';
export async function renderQr(
  value: string,
  options: {
    enabled?: boolean;
    path?: string;
    stderr?: (value: string) => void;
  } = {},
) {
  if (options.enabled === false) return { qrAscii: null, qrPath: null };
  const { default: QRCode } = await import('qrcode');
  const terminalPromise = QRCode.toString(value, {
    type: 'terminal',
    small: true,
  });
  const filePromise = options.path
    ? options.path.endsWith('.svg')
      ? QRCode.toString(value, { type: 'svg' })
      : QRCode.toBuffer(value, { type: 'png' })
    : undefined;
  const [qrAscii, fileContent] = await Promise.all([
    terminalPromise,
    filePromise,
  ]);
  (options.stderr ?? ((text) => process.stderr.write(text)))(qrAscii + '\n');
  if (options.path && fileContent !== undefined)
    await writeFile(options.path, fileContent, { mode: 0o600 });
  return { qrAscii, qrPath: options.path ?? null };
}
