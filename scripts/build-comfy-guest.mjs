import { build } from 'esbuild';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { insideProject, projectDirectory } from '../src/core/paths.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = projectDirectory(root, '.runtime', 'native');
await build({
  absWorkingDir: root,
  entryPoints: ['native/desktop/frontend/comfy-guest.ts'],
  bundle: true,
  format: 'iife',
  globalName: 'MixcatComfyGuestBridge',
  platform: 'browser',
  target: 'chrome154',
  outfile: insideProject(root, join(output, 'comfy-guest.js')),
});
