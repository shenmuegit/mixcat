import assert from 'node:assert/strict';
import { cpSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { CanvasStore } from '../../../src/core/canvases.js';
import type { CanvasCommand } from '../../../src/shared/canvases.js';

const [mode, directory] = process.argv.slice(2);
if (!directory) throw Error('A controlled fixture directory is required');
const state = (store: CanvasStore) => ({ ...store.command({ operation: 'list' }), ...store.command({ operation: 'get_library' }) });
if (mode === 'read') {
  const store = new CanvasStore(directory);
  try { process.stdout.write(JSON.stringify(state(store))); }
  finally { store.close(); }
} else {
  const root = join(directory, 'typescript'), rustRoot = join(directory, 'rust');
  mkdirSync(root, { recursive: true });
  let store = new CanvasStore(root);
  const create: CanvasCommand = { operation: 'create', requestId: 'seed', name: ' 原画布 ' };
  const canvas = store.command(create).canvas!;
  assert.equal(canvas.name, '原画布');
  const image = (id: string) => ({ id, mimeType: 'image/png', dataURL: 'data:image/png;base64,iVBORw0KGgo=', created: 1 });
  const scene = { elements: [{ id: 'deleted', type: 'image', fileId: 'gone', isDeleted: true }, { id: 'live', type: 'image', fileId: 'shared', x: 1, y: 2 }], appState: { '10': 1, '2': 2, theme: 'dark', zoom: { value: 1e-7 }, '🐱': 'cat', '\ue000': 'private' }, files: { gone: image('gone'), shared: image('shared') } };
  const save: CanvasCommand = { operation: 'save', requestId: 'save', id: canvas.id, expectedRevision: 1, scene };
  store.command(save);
  store.close(); cpSync(root, rustRoot, { recursive: true }); store = new CanvasStore(root);
  const commands: unknown[] = [
    create, { operation: 'list' }, { operation: 'read', id: canvas.id }, save,
    { scene: { files: scene.files, appState: scene.appState, elements: scene.elements }, expectedRevision: 1, id: canvas.id, requestId: 'save', operation: 'save' },
    { operation: 'rename', requestId: 'rename', id: canvas.id, expectedRevision: 2, name: ' 新名称 ' },
    { operation: 'delete', requestId: 'stale', id: canvas.id, expectedRevision: 1 },
    { operation: 'save_library', requestId: 'library', expectedRevision: 0, items: [{ id: 'item', status: 'unpublished', created: 1, elements: [{ id: 'box', type: 'rectangle', width: 20, height: 10 }] }] },
    { operation: 'save_library', requestId: 'stale-library', expectedRevision: 0, items: [] },
    { operation: 'get_library' },
    { operation: 'save', requestId: 'invalid', id: canvas.id, expectedRevision: 3, scene: { elements: [], appState: {}, files: { invalid: { dataURL: 'https://example.test/image.png' } } } },
    { operation: 'read', id: canvas.id },
    { operation: 'save', requestId: 'save', id: canvas.id, expectedRevision: 1, scene: { ...scene, appState: {} } },
    { operation: 'delete', requestId: 'delete', id: canvas.id, expectedRevision: 3 },
    { operation: 'read', id: canvas.id }, save,
  ];
  const steps = [];
  for (const command of commands) {
    let reply: unknown = null, error: string | null = null;
    try { reply = store.desktopCommand(command as CanvasCommand); }
    catch (cause) { error = cause instanceof Error ? cause.message : String(cause); }
    steps.push({ command, reply, error, state: state(store) });
  }
  assert.match(steps[6].error!, /版本/);
  assert.match((steps[10].reply as { rejected: string }).rejected, /图片/);
  assert.deepEqual((steps[11].reply as { canvas: { scene: unknown } }).canvas.scene, { ...scene, elements: [scene.elements[1]], files: { shared: image('shared') } });
  const expected = state(store); store.close(); store = new CanvasStore(root);
  assert.deepEqual(state(store), expected); store.close();
  process.stdout.write(JSON.stringify({ rustRoot, steps }));
}
