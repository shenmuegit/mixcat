import { resolve } from 'node:path';
import { run, root } from './native-build.mjs';

for (const args of [
  ['scripts/verify-rust-desktop.mjs', 'frontend'],
  ['scripts/verify-engine-workbench.mjs'],
  ['scripts/verify-rust-desktop.mjs', 'lifecycle'],
]) {
  await run(process.execPath, [resolve(root, args[0]), ...args.slice(1)], root, process.env);
}
