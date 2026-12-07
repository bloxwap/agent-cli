import { expect, test, vi } from 'vitest';

test('cli entrypoint invokes runCli with process defaults', async () => {
  const originalArgv = [...process.argv];
  const originalExitCode = process.exitCode;
  const originalIsTty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  const chunks: string[] = [];
  const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((
    chunk: string | Uint8Array,
  ) => {
    chunks.push(String(chunk));
    return true;
  }) as typeof process.stdout.write);
  try {
    process.argv = ['node', 'cli.js', '--help'];
    Object.defineProperty(process.stdin, 'isTTY', {
      value: true,
      configurable: true,
      writable: true,
    });
    await import('../src/cli.js');
    const parsed = JSON.parse(chunks.join('')) as {
      ok: boolean;
      data: { commands: { name: string }[] };
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.data.commands.length).toBeGreaterThan(0);
    expect(process.exitCode).toBe(0);
  } finally {
    writeSpy.mockRestore();
    process.argv = originalArgv;
    process.exitCode = originalExitCode;
    if (originalIsTty) {
      Object.defineProperty(process.stdin, 'isTTY', originalIsTty);
    } else {
      Reflect.deleteProperty(process.stdin, 'isTTY');
    }
  }
});
