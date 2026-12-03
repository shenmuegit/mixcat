import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { insideProject, projectDirectory } from '../src/core/paths.ts';
import { installAccountFixture } from './electron-account-fixture.mjs';
import { openRendererFixture } from './human-review-electron-fixture.mjs';

const root = resolve('.');
const largePng = 'iVBORw0KGgoAAAANSUhEUgAAAKAAAABkCAIAAACO1KzYAAAA/UlEQVR42u3dMQ2AMBBA0bpACVYwgAE8saOFCQUMTATGbhjo2qYtL/kGem/pcrlw3lEdF4wAsAALsAALsAALMGABFmABFmABFmDAAqw/AQ/jpJIBBgwYMGDAgAELsACrYuD3OqoNMGDAgAED9skSYAEGDBgwYMCAAQuw+gCet725kg951qVYgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAFbALcADhgwYMACLMACDBgwYMCAAQMWYDULLBfABViABViAAQuwAAuwAAuwAAswYAEWYAFWnj7SWWGkj5frCgAAAABJRU5ErkJggg==';
const smallPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6BsUAAAAASUVORK5CYII=';

test('built desktop imports and previews same-named local images via the native bridge', async t => {
  const fixture = mkdtempSync(join(projectDirectory(root, '.runtime', 'implementation', 'attachment-gallery'), 'electron-'));
  const at = name => insideProject(fixture, join(fixture, name));
  const original = join(projectDirectory(fixture, 'selection', 'original'), '同名图片.png');
  const revised = join(projectDirectory(fixture, 'selection', 'revised'), '同名图片.png');
  const third = join(projectDirectory(fixture, 'selection', 'third'), '同名图片.png');
  const audio = join(projectDirectory(fixture, 'selection'), '录音.wav');
  writeFileSync(original, Buffer.from(largePng, 'base64'));
  writeFileSync(revised, Buffer.from(smallPng, 'base64'));
  writeFileSync(third, Buffer.from(largePng, 'base64'));
  const wave = Buffer.alloc(204);
  wave.write('RIFF', 0);
  wave.writeUInt32LE(196, 4);
  wave.write('WAVEfmt ', 8);
  wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(1, 20);
  wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(8000, 24);
  wave.writeUInt32LE(16000, 28);
  wave.writeUInt16LE(2, 32);
  wave.writeUInt16LE(16, 34);
  wave.write('data', 36);
  wave.writeUInt32LE(160, 40);
  writeFileSync(audio, wave);
  installAccountFixture(fixture, path => insideProject(fixture, path));
  cpSync(join(root, 'dist', 'client'), projectDirectory(fixture, 'dist', 'client'), { recursive: true });
  const sentCommandIdPath = at('send-command-id.txt');
  // Keep the production preload, worker and IPC. Script the chooser and observe the send command ID.
  writeFileSync(at('main.cjs'), `const {dialog,ipcMain}=require('electron');
const {writeFileSync}=require('node:fs');
const handle=ipcMain.handle.bind(ipcMain);
ipcMain.handle=(channel,listener)=>handle(channel,channel==='mixcat:command'?(event,envelope)=>{
  if(envelope?.command?.type==='send_message') writeFileSync(${JSON.stringify(sentCommandIdPath)},envelope.id);
  return listener(event,envelope);
}:listener);
process.argv.push(${JSON.stringify('--workbench-root=' + fixture)});
process.env.MIXCAT_ROOT=${JSON.stringify(fixture)};
process.env.MIXCAT_CODEX=${JSON.stringify(process.execPath)};
let selections=0;
dialog.showOpenDialog=async (_,options)=>{
  if(options.title !== '添加节点会话附件') throw Error('Unexpected fixture file chooser');
  return {canceled:false,filePaths:++selections===1?${JSON.stringify([original, revised, audio])}:${JSON.stringify([original, revised, third])}};
};
require('./dist/client/desktop/main.cjs');`);
  const window = await openRendererFixture(root, fixture);
  t.after(async () => {
    await window.close();
    console.log(JSON.stringify({ fixture, nativeAttachmentBridge: true }));
  });
  const { click, evaluate, poll, pressKey, rpc, screenshot } = window;
  await poll(() => evaluate("!!document.querySelector('.page-heading')"));
  const project = await evaluate("window.mixcat.command({id:'fixture-gallery-create', command:{type:'create_demo'}}).then(reply => reply.snapshot.selected.project)");
  assert.equal(project.mode, 'demo');
  await click('.project-card', '发布清单 · 演练项目');
  await click('.react-flow__node[data-id=plan] h3');
  await click('.node-composer .session-attach');
  const imageTile = index => `.attachment-list .session-attachment:nth-child(${index}) .attachment-preview-button`;
  const dialogImage = "document.querySelector('dialog[open] .image-preview-stage img')";
  await poll(() => evaluate("document.querySelectorAll('.session-attachment[data-attachment-id]').length === 3"));
  const attachmentIds = () => evaluate("[...document.querySelectorAll('.session-attachment[data-attachment-id]')].map(node => node.dataset.attachmentId)");
  const [originalId, revisedId, audioId] = await attachmentIds();
  assert.equal(new Set([originalId, revisedId, audioId]).size, 3);
  for (const [index, id] of [originalId, revisedId].entries()) {
    const tile = `[data-attachment-id="${id}"]`;
    const label = `同名附件第 ${index + 1} 项 同名图片.png`;
    assert.deepEqual(await evaluate(`(() => {
      const item = document.querySelector(${JSON.stringify(tile)});
      const ordinal = item.querySelector('.session-attachment-ordinal');
      return {
        ordinal: ordinal?.textContent,
        visible: !!ordinal?.getClientRects().length,
        preview: item.querySelector('.attachment-preview-button').getAttribute('aria-label'),
        remove: item.querySelector('.attachment-remove-button').getAttribute('aria-label')
      };
    })()`), { ordinal: String(index + 1), visible: true, preview: `预览${label}`, remove: `移除${label}` });
  }
  assert.equal(await evaluate("document.querySelectorAll('.session-attachment-ordinal').length"), 2);
  await screenshot('native-duplicate-attachments.png');
  await click(imageTile(1));
  await poll(() => evaluate(`${dialogImage}?.naturalWidth === 160`));
  assert.equal(await evaluate("document.querySelector('.image-preview-count').textContent.trim()"), '1 / 2');
  await screenshot('native-image-gallery.png');
  await click('dialog[open] button[aria-label=下一张]');
  await poll(() => evaluate(`${dialogImage}?.naturalWidth === 1`));
  assert.equal(await evaluate("document.querySelector('.image-preview-count').textContent.trim()"), '2 / 2');
  await pressKey('Escape', 'Escape', 27);
  await poll(() => evaluate(`!document.querySelector('dialog[open]') && document.activeElement.matches(${JSON.stringify(imageTile(1))})`));
  await click('button[aria-label="预览 录音.wav"]');
  await poll(() => evaluate("document.querySelector('dialog[open] audio')?.controls"));
  assert.equal(await evaluate("!!document.querySelector('dialog[open] .image-preview-count')"), false);
  await pressKey('Escape', 'Escape', 27);
  await poll(() => evaluate("!document.querySelector('dialog[open]')"));
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await click('button[aria-label="移除同名附件第 2 项 同名图片.png"]');
  assert.deepEqual(await attachmentIds(), [originalId, audioId]);
  assert.equal(await evaluate("!!document.querySelector('.session-attachment-ordinal, [data-departing]')"), false);
  await click('.react-flow__node[data-id=implement] h3');
  await poll(async () => (await attachmentIds()).length === 0);
  await click('.react-flow__node[data-id=plan] h3');
  await poll(async () => (await attachmentIds()).length === 2);
  assert.deepEqual(await attachmentIds(), [originalId, audioId]);
  await click('button[aria-label="预览 同名图片.png"]');
  await poll(() => evaluate(`${dialogImage}?.naturalWidth === 160`));
  await pressKey('Escape', 'Escape', 27);
  await poll(() => evaluate("!document.querySelector('dialog[open]')"));
  await click('button[aria-label="移除附件 录音.wav"]');
  await click('.node-composer button[type=submit]');
  const receipt = await poll(async () => {
    const id = existsSync(sentCommandIdPath) && readFileSync(sentCommandIdPath, 'utf8');
    if (!id) return;
    const result = await evaluate(`window.mixcat.inspect(${JSON.stringify(id)})`);
    assert.notEqual(result.status, 'failed', result.error);
    return result.status === 'succeeded' && result.result;
  });
  const tasks = receipt.snapshot.selected.tasks;
  assert.equal(tasks.filter(task => task.nodeId === 'plan').length, 1);
  const entryId = `input:${tasks.find(task => task.nodeId === 'plan').id}`;
  const submittedAttachmentIds = selected => selected.conversation.find(entry => entry.id === entryId).content
    .flatMap(item => item.mixcatAttachment ? [item.mixcatAttachment.artifact_id] : []);
  assert.deepEqual(submittedAttachmentIds(receipt.snapshot.selected), [originalId]);
  await poll(() => evaluate("!document.querySelector('.session-attachment')"));
  const snapshot = await evaluate(`window.mixcat.command({id:'fixture-gallery-history',command:{type:'read_history',projectId:${JSON.stringify(project.id)},nodeId:'plan'}}).then(reply => reply.snapshot.selected)`);
  assert.deepEqual(submittedAttachmentIds(snapshot), [originalId]);

  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await click('.node-composer .session-attach');
  const [retainedId] = await poll(async () => {
    const ids = await attachmentIds();
    return ids.length === 3 && ids;
  });
  const duringOverlap = await evaluate(`(async () => {
    const [, first, second] = document.querySelectorAll('.session-attachment .attachment-remove-button');
    const lastTile = second.closest('.session-attachment');
    const pending = [];
    const schedule = window.setTimeout;
    // Release the two 140 ms removal callbacks in order, independent of renderer scheduling.
    window.setTimeout = (callback, delay, ...args) => delay === 140
      ? -pending.push(() => callback(...args)) : schedule(callback, delay, ...args);
    try {
      first.click();
      await new Promise(requestAnimationFrame);
      second.click();
      await new Promise(requestAnimationFrame);
    } finally { window.setTimeout = schedule; }
    if (pending.length !== 2) throw Error('Expected two attachment removal callbacks');
    pending[0]();
    await new Promise(requestAnimationFrame);
    const overlap = { ordinal: lastTile.querySelector('.session-attachment-ordinal')?.textContent, inert: lastTile.inert, mounted: lastTile.isConnected };
    pending[1]();
    return overlap;
  })()`);
  assert.deepEqual(duringOverlap, { ordinal: '3', inert: true, mounted: true });
  await poll(() => evaluate("!document.querySelector('.session-attachment-ordinal, [data-departing]')"));
  assert.deepEqual(await attachmentIds(), [retainedId]);
});
