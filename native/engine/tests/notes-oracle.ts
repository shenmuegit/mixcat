import assert from 'node:assert/strict';
import { cpSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NotesStore } from '../../../src/core/notes.js';
import type { NoteMutation } from '../../../src/shared/notes.js';

const [mode, directory] = process.argv.slice(2);
if (!directory) throw Error('A controlled fixture directory is required');
if (mode === 'read') {
  const store = new NotesStore(directory);
  try { process.stdout.write(JSON.stringify({ notes: store.read() })); }
  finally { store.close(); }
} else if (mode === 'ordering') {
  const root = join(directory, 'typescript'), rustRoot = join(directory, 'rust');
  mkdirSync(root, { recursive: true });
  const store = new NotesStore(root);
  for (const [index, id] of ['a', 'A', '_', '-'].entries()) store.mutate({ request_id: `seed-${index}`, operation: 'create', expected_revision: index, id, title: id });
  const baseline = store.read(); baseline.notes.forEach(note => note.order = 0); store.close();
  const legacy = new DatabaseSync(join(root, '.mixcat', 'notes', 'notes.sqlite'));
  legacy.prepare('UPDATE notes_state SET body=?').run(JSON.stringify(baseline.notes)); legacy.close();
  cpSync(root, rustRoot, { recursive: true });
  const reopened = new NotesStore(root);
  const input: NoteMutation = { request_id: 'append', operation: 'create', expected_revision: 4, id: 'new', title: 'New' };
  const reply = reopened.mutate(input); reopened.close();
  assert.deepEqual([...reply.notes.notes].sort((a, b) => a.order - b.order).map(note => note.id), ['_', '-', 'a', 'A', 'new']);
  process.stdout.write(JSON.stringify({ rustRoot, input, reply }));
} else {
  const root = join(directory, 'typescript'), rustRoot = join(directory, 'rust');
  mkdirSync(root, { recursive: true });
  let store = new NotesStore(root);
  const create: NoteMutation = { request_id: 'seed', operation: 'create', expected_revision: 0, id: 'root', title: ' 原笔记 ', body: '# 原文\r\n中文' };
  const initial = store.mutate(create);
  assert.equal(initial.notes.notes[0].title, '原笔记');
  store.close();
  const legacy = new DatabaseSync(join(root, '.mixcat', 'notes', 'notes.sqlite'));
  legacy.prepare('UPDATE note_receipts SET request=? WHERE id=?').run(JSON.stringify(create), create.request_id);
  legacy.close();
  cpSync(root, rustRoot, { recursive: true }); store = new NotesStore(root);
  const inputs: NoteMutation[] = [
    { request_id: 'edit', operation: 'edit', expected_revision: 1, id: 'root', title: '新标题', body: '新正文\r\n🐱' },
    { request_id: 'stale', operation: 'edit', expected_revision: 1, id: 'root', body: 'must reject' },
    { body: '新正文\r\n🐱', title: '新标题', id: 'root', expected_revision: 1, operation: 'edit', request_id: 'edit' },
    { request_id: 'edit', operation: 'edit', expected_revision: 1, id: 'root', body: 'different' },
    { request_id: 'second', operation: 'create', expected_revision: 2, id: 'second', title: 'Second' },
    { request_id: 'child', operation: 'create', expected_revision: 3, id: 'child', title: 'Child', parentId: 'root' },
    { request_id: 'reorder', operation: 'move', expected_revision: 4, id: 'second', beforeId: 'root' },
    { request_id: 'cycle', operation: 'move', expected_revision: 5, id: 'root', parentId: 'child' },
    { request_id: 'link', operation: 'associate', expected_revision: 5, id: 'second', targetId: 'child', linked: true },
    { request_id: 'delete', operation: 'delete', expected_revision: 6, id: 'root' },
    create,
    { request_id: 'reuse', operation: 'create', expected_revision: 7, id: 'root', title: 'must reject' },
  ];
  const steps = [];
  for (const input of inputs) {
    let reply: unknown = null, error: string | null = null;
    try { reply = store.mutate(input); }
    catch (cause) { error = cause instanceof Error ? cause.message : String(cause); }
    steps.push({ command: { type: 'update_note', input }, reply, error, state: { notes: store.read() } });
  }
  assert.match(steps[1].error!, /版本已变化/);
  assert.equal((steps[2].reply as typeof initial).notes.revision, 2);
  assert.match(steps[7].error!, /循环/);
  const expected = store.read(); store.close(); store = new NotesStore(root);
  assert.deepEqual(store.read(), expected);
  store.close();
  process.stdout.write(JSON.stringify({ rustRoot, initial: { notes: initial.notes }, steps }));
}
