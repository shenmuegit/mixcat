import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { nativeBinaries, root } from './comfy-maintain.mjs';

if (process.argv.length > 3) throw Error('Usage: prepare-comfy [PROJECT]');
const { engine } = nativeBinaries();
await new Promise<void>((accept, reject) => {
  const child = spawn(engine, ['--prepare-comfy', resolve(process.argv[2] ?? '.')], {
    cwd: root,
    env: { ...process.env, NODE_DISABLE_COMPILE_CACHE: '1' },
    windowsHide: true,
    stdio: 'inherit',
  });
  child.once('error', reject);
  child.once('close', (code) => (code === 0 ? accept() : reject(Error(`Comfy preparation failed (${code}).`))));
});
