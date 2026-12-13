import assert from 'node:assert/strict';
import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { DocumentMediaStore } from '../../../src/core/document-media.js';
import type { DocumentMediaCommand } from '../../../src/shared/document-media.js';

const [mode, directory] = process.argv.slice(2);
if (!directory) throw Error('A controlled fixture directory is required');
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
const name = createHash('sha256').update(Buffer.from(png, 'base64')).digest('hex') + '.png';
const notes = { kind: 'notes' as const }, project = { kind: 'project' as const, projectId: 'project', path: 'docs/spec.md' };
const open = (root: string) => new DocumentMediaStore(root, id => { if (id !== 'project') throw Error('Unknown project'); return join(root, 'project'); });
if (mode === 'read') {
  const store = open(directory);
  process.stdout.write(JSON.stringify([
    store.command({ operation: 'read', source: notes, href: `assets/${name}` }),
    store.command({ operation: 'read', source: project, href: `mixcat-asset:${name}` }),
  ]));
} else {
  const root = join(directory, 'typescript'), rustRoot = join(directory, 'rust');
  mkdirSync(join(root, 'project', 'images'), { recursive: true });
  writeFileSync(join(root, 'project', 'images', '图.png'), Buffer.from(png, 'base64'));
  const store = open(root);
  const note = store.command({ operation: 'import', source: notes, name: '../../ignored.png', mime: 'image/png', base64: png });
  const doc = store.command({ operation: 'import', source: project, name: '图片.png', mime: 'image/png', base64: png });
  assert.equal(note.href, `assets/${name}`); assert.equal(doc.href, `mixcat-asset:${name}`);
  cpSync(root, rustRoot, { recursive: true });
  const commands: unknown[] = [
    { operation: 'read', source: notes, href: note.href },
    { operation: 'read', source: project, href: note.href },
    { operation: 'read', source: project, href: doc.href },
    { operation: 'read', source: { ...project, path: 'archive/deep/moved.md' }, href: doc.href },
    { operation: 'read', source: project, href: '../images/%E5%9B%BE.png' },
    { operation: 'import', source: notes, name: 'same.png', mime: 'image/png', base64: png },
    ...['../../outside.png', '/absolute.png', 'C:/secret.png', '//server/a.png', '../.mixcat/state/a.png', '../.mixcat./state/a.png', '../.git/a.png', 'file:///G:/outside.png', 'https://example.test/a.png', '%ZZ.png', '%ff.png', 'a.png?x'].map(href => ({ operation: 'read', source: project, href })),
    { operation: 'import', source: notes, name: 'active.svg', mime: 'image/svg+xml', base64: 'PHN2Zy8+' },
    { operation: 'import', source: notes, name: 'bad.png', mime: 'image/png', base64: 'broken!' },
    { operation: 'import', source: notes, name: 'bad.png', mime: 'image/png', base64: 'PHNjcmlwdD4=' },
    ...[
      ['image/jpeg', [255, 216, 255]], ['image/gif', [...Buffer.from('GIF89a')]],
      ['image/webp', [...Buffer.from('RIFF0000WEBP')]], ['audio/mpeg', [...Buffer.from('ID3')]],
      ['audio/wav', [...Buffer.from('RIFF0000WAVE')]], ['audio/ogg', [...Buffer.from('OggS')]],
      ['audio/mp4', [...Buffer.from('0000ftyp')]], ['video/mp4', [...Buffer.from('1111ftyp')]],
      ['video/webm', [26, 69, 223, 163]],
    ].map(([mime, bytes]) => ({ operation: 'import', source: notes, name: 'ignored', mime, base64: Buffer.from(bytes as number[]).toString('base64') })),
    { operation: 'read', source: { kind: 'other' }, href: 'a.png' },
    { operation: 'import', source: { ...project, path: '../outside.md' }, name: 'bad', mime: 'image/png', base64: png },
  ];
  const steps: { command: unknown; reply: ReturnType<DocumentMediaStore['command']> | null; error: string | null }[] = [];
  function record(command: unknown) {
    let reply: ReturnType<DocumentMediaStore['command']> | null = null, error: string | null = null;
    try { reply = store.command(command as DocumentMediaCommand); }
    catch (cause) { error = cause instanceof Error ? cause.message : String(cause); }
    steps.push({ command, reply, error });
    return reply;
  }
  for (const command of commands) {
    const reply = record(command);
    if (reply?.href) record({ operation: 'read', source: (command as DocumentMediaCommand).source, href: reply.href });
  }
  assert.match(steps[1].error!, /不存在/); assert.equal(steps[4].error, null);
  process.stdout.write(JSON.stringify({ rustRoot, steps }));
}
