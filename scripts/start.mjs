import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { projectDirectory } from '../src/core/paths.ts';
import { bundledEngine, desktopExecutable } from './desktop-binaries.ts';

const root = resolve(process.cwd());
const binary = desktopExecutable(root);
if (!existsSync(binary)) throw Error('Run npm run build before starting Mixcat.');
bundledEngine(root, binary);
const tmp = projectDirectory(root, '.runtime', 'client', 'tmp');
const env = { ...process.env, MIXCAT_ROOT: root, TMPDIR: tmp, TMP: tmp, TEMP: tmp };
const child = spawn(binary, ['--workbench-root=' + root, ...process.argv.slice(2)], {
  cwd: root, env, stdio: 'inherit', windowsHide: true,
});
child.once('error', error => { console.error(error.message); process.exitCode = 1; });
child.once('close', code => { process.exitCode = code ?? 1; });
