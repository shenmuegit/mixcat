import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { nativeBinaries } from './comfy-maintain.mjs';

const args = process.argv.slice(2);
if (args.length !== 4 || args[0] !== '--project' || args[2] !== '--provider' || !args[1] || !args[3]) {
  throw Error('Usage: verify-comfy-live --project PROJECT --provider CONNECTION_ID');
}
const { engine } = nativeBinaries();
const child = spawnSync(engine, ['--check-comfy-provider', resolve(args[1]), args[3]], {
  stdio: 'inherit', windowsHide: true
});
if (child.error) throw child.error;
process.exitCode = child.status ?? 1;
