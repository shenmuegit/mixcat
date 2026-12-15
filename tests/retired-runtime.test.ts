import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { join } from 'node:path';
import { build } from 'esbuild';

test('the retired reset utility cannot overwrite grouped projects', () => {
  for (const file of ['scripts/reset-project-data.ts', 'src/core/project-reset.ts']) {
    assert.equal(existsSync(file), false, file);
  }
});

test('current development, verification and packaging commands have no dependency on the retired runtime', async () => {
  const entryPoints = readdirSync('scripts').filter(file => /\.(mjs|ts)$/.test(file)).map(file => join('scripts', file));
  const { metafile } = await build({
    entryPoints, platform: 'node', packages: 'external', format: 'esm', bundle: true,
    write: false, entryNames: '[name]-[hash]', outdir: '.runtime/client/tmp', metafile: true
  });
  for (const [file, entry] of Object.entries(metafile.inputs)) {
    assert.doesNotMatch(file, /^(src\/(desktop|core)|tests\/fixtures\/legacy-desktop|prototypes\/desktop)\//);
    for (const item of entry.imports) assert.doesNotMatch(item.path, /^(electron$|@electron\/)/);
    if (file.startsWith('scripts/')) {
      assert.doesNotMatch(readFileSync(file, 'utf8'), /legacy-desktop|core-worker|core\/worker\.cjs/);
    }
  }
});
