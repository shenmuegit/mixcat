import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { projectDirectory } from '../src/core/paths.js';
import { parseReviewCatalog, reviewEntryAtHash, reviewHref, searchReviewCatalog } from '../src/renderer/boardui-review/catalog.js';

const spec = readFileSync(new URL('../docs/design/2026-11-24-boardui-mixcat-design.md', import.meta.url), 'utf8');

test('the review directory has every current number in spec order', () => {
  const entries = parseReviewCatalog(spec);
  const headings = Array.from(spec.matchAll(/^#### (\d{3}) ([a-z0-9-]+)\s*$/gm), match => [Number(match[1]), match[2]]);
  assert.equal(entries.length, 128);
  assert.equal(new Set(entries.map(entry => entry.id)).size, 128);
  assert.deepEqual(entries.map(({ id, slug }) => [id, slug]), headings);
  assert.equal(entries.filter(entry => entry.technical).length, 10);
  assert(entries.some(entry => entry.id === 59 && entry.slug === 'badge' && entry.technical));
  assert(entries.every(entry => entry.id !== 25 && entry.id !== 70));
});

test('direct review addresses validate the number and the identifier', () => {
  const entries = parseReviewCatalog(spec);
  const tree = entries.find(entry => entry.id === 34)!;
  assert.equal(reviewHref(tree), '#/034/tree-view');
  assert.equal(reviewEntryAtHash(entries, reviewHref(tree)), tree);
  assert.equal(reviewEntryAtHash(entries, '#/034/toast'), undefined);
  assert.equal(reviewEntryAtHash(entries, '#/025/draft'), undefined);
  assert.equal(reviewEntryAtHash(entries, '#/34/tree-view'), undefined);
});

test('directory search combines numbers, names and identifiers', () => {
  const entries = parseReviewCatalog(spec);
  assert.deepEqual(searchReviewCatalog(entries, ' 098 问答 ').map(entry => entry.id), [98]);
  assert.deepEqual(searchReviewCatalog(entries, 'AGENT-LIMITS-CARD').map(entry => entry.id), [97]);
  assert.deepEqual(searchReviewCatalog(entries, '059').map(entry => entry.id), [59]);
  assert.equal(searchReviewCatalog(entries, '工作台动画中不存在的编号').length, 0);
});

test('a rejected review build preserves the previously published application', () => {
  const root = resolve('.');
  const fixture = mkdtempSync(join(projectDirectory(root, '.runtime', 'boardui-review'), 'publication-'));
  for (const path of ['scripts', 'src/core', 'src/desktop', 'src/renderer/boardui-review', 'docs/design']) {
    projectDirectory(fixture, ...path.split('/'));
  }
  for (const file of ['scripts/boardui-review.mjs', 'src/core/paths.ts', 'src/renderer/boardui-review/catalog.ts',
    'src/renderer/boardui-review/index.html', 'docs/design/2026-11-24-boardui-mixcat-design.md']) {
    copyFileSync(join(root, file), join(fixture, file));
  }
  writeFileSync(join(fixture, 'src/renderer/boardui-review/main.tsx'), "import './sample.css'; document.title = 'review';");
  writeFileSync(join(fixture, 'src/renderer/boardui-review/sample.css'), 'body { color: black; }');
  const desktop = join(fixture, 'src/desktop/boardui-review.ts');
  writeFileSync(desktop, "console.log('review entry');");
  const build = () => spawnSync(process.execPath, ['scripts/boardui-review.mjs', '--build'], { cwd: fixture, encoding: 'utf8', windowsHide: true });
  const approved = build();
  assert.equal(approved.status, 0, approved.stderr);
  const appRoot = join(fixture, '.runtime/boardui-review/app');
  const pointer = join(appRoot, 'current');
  const buildName = readFileSync(pointer, 'utf8');
  const executable = join(appRoot, buildName, 'main.cjs');
  const previousBytes = readFileSync(executable);

  writeFileSync(join(fixture, 'src/core/not-for-review.ts'), "console.log('not for review');");
  writeFileSync(desktop, "import '../core/not-for-review.ts';");
  const rejected = build();
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /src\/core\/not-for-review\.ts/);
  assert.equal(readFileSync(pointer, 'utf8'), buildName);
  assert.deepEqual(readFileSync(executable), previousBytes);
});
