import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CanvasStore } from '../src/core/canvases.js';
import { projectDirectory } from '../src/core/paths.js';
import { CANVAS_LIBRARY_LIMIT, type CanvasScene } from '../src/shared/canvases.js';
import { CanvasSaveQueue } from '../src/renderer/canvas-autosave.js';

test('a rejected library save can be corrected without replaying the oversized items', async t => {
  const store = new CanvasStore(mkdtempSync(join(projectDirectory(resolve('.'), '.runtime', 'canvas-tests'), 'library-')));
  t.after(() => store.close());
  const queue = new CanvasSaveQueue<unknown[]>(0, [], async request => {
    const reply = store.desktopCommand({ operation: 'save_library', requestId: request.requestId,
      expectedRevision: request.expectedRevision, items: request.value });
    return reply.rejected ? { rejected: reply.rejected } : reply.libraryRevision!;
  }, () => {});
  const item = { id: 'item', status: 'unpublished', created: 1, elements: [], name: 'fixed' };
  queue.change([{ ...item, name: 'x'.repeat(CANVAS_LIBRARY_LIMIT) }]);
  assert.equal(await queue.flush(), false);
  assert.match(queue.error!, /8 MiB/);
  assert.equal(queue.dirty, true);
  queue.change([item]);
  assert.equal(queue.error, null, 'the previous rejection must not block autosave of corrected items');
  assert.equal(await queue.flush(), true);
  assert.equal(queue.dirty, false);
  assert.deepEqual(store.command({ operation: 'get_library' }).library, { revision: 1, items: [item] });
});

test('correcting an invalid scene saves the edited version at the original revision', async t => {
  const store = new CanvasStore(mkdtempSync(join(projectDirectory(resolve('.'), '.runtime', 'canvas-tests'), 'scene-')));
  t.after(() => store.close());
  const canvas = store.command({ operation: 'create', requestId: 'create' }).canvas!;
  const queue = new CanvasSaveQueue<CanvasScene>(canvas.revision, canvas.scene, async request => {
    const reply = store.desktopCommand({ operation: 'save', id: canvas.id, requestId: request.requestId,
      expectedRevision: request.expectedRevision, scene: request.value });
    return reply.rejected ? { rejected: reply.rejected } : reply.saved!.revision;
  }, () => {});
  queue.change({ ...canvas.scene, files: { bad: {} } });
  assert.equal(await queue.flush(), false);
  assert.match(queue.error!, /图片格式/);
  const corrected = { ...canvas.scene, elements: [{ id: 'rect', type: 'rectangle' }] };
  queue.change(corrected);
  assert.equal(queue.error, null);
  assert.equal(await queue.flush(), true);
  const saved = store.command({ operation: 'read', id: canvas.id }).canvas!;
  assert.deepEqual(saved.scene, corrected);
  assert.equal(saved.revision, 2);
});

test('a correction arriving during validation supersedes the rejected payload', async () => {
  let rejectPayload!: (result: { rejected: string }) => void;
  const calls: string[] = [];
  const queue = new CanvasSaveQueue(1, 'initial', async request => {
    calls.push(request.value);
    if (calls.length === 1) return new Promise<{ rejected: string }>(resolve => { rejectPayload = resolve; });
    return 2;
  }, () => {});
  queue.change('invalid');
  const saving = queue.flush();
  queue.change('corrected');
  rejectPayload({ rejected: 'invalid input' });
  assert.equal(await saving, true);
  assert.deepEqual(calls, ['invalid', 'corrected']);
  assert.equal(queue.dirty, false);
});

test('canvas saves drain later edits before becoming clean', async () => {
  let complete!: (revision: number) => void;
  const calls: { requestId: string; expectedRevision: number; value: string }[] = [];
  const queue = new CanvasSaveQueue(1, 'initial', request => {
    calls.push(request);
    return calls.length === 1 ? new Promise<number>(resolve => complete = resolve) : Promise.resolve(3);
  }, () => {});
  queue.change('first'); const saving = queue.flush();
  queue.change('second'); assert.equal(queue.dirty, true);
  complete(2); assert.equal(await saving, true);
  assert.deepEqual(calls.map(call => [call.expectedRevision, call.value]), [[1, 'first'], [2, 'second']]);
  assert.equal(queue.dirty, false); assert.equal(queue.revision, 3);
});

test('failed canvas saves retain edits and retry the identical request before newer edits', async () => {
  const calls: { requestId: string; expectedRevision: number; value: string }[] = [];
  const queue = new CanvasSaveQueue(1, 'initial', async request => {
    calls.push(request); if (calls.length === 1) throw Error('connection interrupted');
    return calls.length === 2 ? 2 : 3;
  }, () => {});
  queue.change('first'); assert.equal(await queue.flush(), false);
  queue.change('second'); assert.equal(queue.dirty, true); assert.match(queue.error!, /interrupted/);
  assert.equal(await queue.flush(), true);
  assert.deepEqual(calls[0], calls[1]); assert.equal(calls[2].value, 'second');
  assert.equal(queue.error, null); assert.equal(queue.dirty, false);
});
