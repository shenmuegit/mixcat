import { mkdirSync, statSync, writeFileSync, readFileSync, existsSync, utimesSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { fixturePath, record, seed } from './records.mjs';
import { createScanBoundaries, prepareDocuments } from './document-inputs.mjs';

const [suite, mode, root] = process.argv.slice(2);
const name = suite + '-' + mode;
const dir = fixturePath(root);
const expected = record(name, root);
// The observation includes the absolute project path, so compute the reference
// digest from the recorded inputs and the current fixture directory.
if (suite === 'template') {
  if (mode === 'web-product') {
    const skill = join(root, '.agents/skills/impeccable');
    const digest = createHash('sha256').update(skill).update(join(skill, 'SKILL.md'))
      .update('controlled standalone catalog entry').digest('hex');
    expected.report.items = JSON.parse(JSON.stringify(expected.report.items).replaceAll('@SKILL_DIGEST@', digest));
  }
  const nodes = expected.selected.nodes.map(node => [node.id, node.revision]);
  const input = { template: mode, root, nodes, items: expected.report.items };
  expected.report.observation = createHash('sha256').update(JSON.stringify(input)).digest('hex');
}
// The original checkpoint hashes include the platform's relative paths.
// Recreate them from the recorded file contents, independently of Rust.
if (name === 'comfy-runtime-updates-cycle') {
  const hash = value => createHash('sha256').update(value).digest('hex');
  const files = Object.keys(expected.assetFiles).sort()
    .map(file => [join('custom_nodes', 'mixcat', file), hash(expected.assetFiles[file])]);
  files.push([join('user', 'models', 'kept.json'), hash('owned nested model')], ['workflow.json', hash('old')]);
  for (const candidate of [expected.candidate, expected.stale, ...expected.final.candidates]) {
    candidate.sourceParts.files = hash(JSON.stringify(files));
    candidate.sourceHash = hash(JSON.stringify(candidate.sourceParts));
  }
}
if (expected.rustRoot) mkdirSync(join(dir, 'rust'), { recursive: true });
if (name === 'document-basics') prepareDocuments(dir);
if (name === 'document-scan-boundaries') {
  createScanBoundaries(dir);
  const markdown = expected.find(item => item.scenario === 'markdown-limit');
  markdown.scan.paths = Array.from({ length: 1000 }, (_, i) => 'docs/' + String(i).padStart(4, '0') + '.md');
}
if (name === 'document-commits') mkdirSync(join(dir, 'rust', '.mixcat', 'state'), { recursive: true });
seed(name, dir);
if (suite === 'items' && existsSync(join(dir, 'docs/source.md'))) {
  const fixed = new Date('2026-01-02T00:00:00.000Z');
  utimesSync(join(dir, 'docs/source.md'), fixed, fixed);
}
if (name === 'document-legacy' || name === 'document-recoveries') {
  for (const [index, sample] of expected.entries()) {
    const work = join(dir, index + '-rust');
    mkdirSync(join(work, 'docs'), { recursive: true });
    const pending = join(work, '.mixcat/state', name === 'document-legacy' ? 'document-pending.json' : 'document-transaction.json');
    if (!existsSync(pending)) continue;
    const text = readFileSync(pending, 'utf8');
    if (!text.includes('@INODE@')) continue;
    const txn = JSON.parse(text);
    const file = sample.phase === 'before-publish'
      ? '.mixcat/state/document-transaction-' + txn.id + '-staged.md'
      : txn.target ?? txn.change.target;
    const info = statSync(join(work, file), { bigint: true });
    writeFileSync(pending, text.replace('@DEVICE@', String(info.dev)).replace('@INODE@', String(info.ino)));
  }
}
process.stdout.write(JSON.stringify(expected));
