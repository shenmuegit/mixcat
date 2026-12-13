import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export function probeReceipt(path: string) {
  if (!existsSync(path)) return { receipt: null, receiptSaved: false, receiptError: null };
  try {
    const receipt = JSON.parse(readFileSync(path, 'utf8'));
    return { receipt, receiptSaved: true, receiptError: null };
  } catch (error) {
    return { receipt: null, receiptSaved: true, receiptError: String(error) };
  }
}

interface NativeExit {
  pid?: number;
  code: number | null;
  signal: NodeJS.Signals | null;
  expired: boolean;
  startedAt: number;
  elapsedMs: number;
}

export async function runDesktopProbe(binary: string, args: string[], root: string, env: NodeJS.ProcessEnv, session: string, prefix = '') {
  const output = openSync(join(session, prefix + 'stdout.log'), 'w');
  let errors: number | undefined;
  try {
    errors = openSync(join(session, prefix + 'stderr.log'), 'w');
    const startedAt = Date.now();
    return await new Promise<NativeExit>((done, fail) => {
      const child = spawn(binary, args, { cwd: root, env, windowsHide: true, stdio: ['ignore', output, errors] });
      let expired = false;
      const timer = setTimeout(() => { expired = true; child.kill(); }, 90_000);
      child.once('error', error => { clearTimeout(timer); fail(error); });
      child.once('close', (code, signal) => {
        clearTimeout(timer);
        done({ pid: child.pid, startedAt, elapsedMs: Date.now() - startedAt, code, signal, expired });
      });
    });
  } finally {
    closeSync(output);
    if (errors !== undefined) closeSync(errors);
  }
}
