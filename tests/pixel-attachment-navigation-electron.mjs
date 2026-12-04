import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { importAttachment } from '../src/desktop/panel-files.ts';
import { projectDirectory } from '../src/core/paths.ts';
import { openFeedFixture } from './feed-electron-fixture.mjs';
import { editorText } from './human-review-electron-fixture.mjs';

test('PX-020 keeps only the in-flight import with its original session across navigation', async t => {
  let workflow, assistant, node, sibling, oldFile, lateFile, newFile, previewFile, choose, hideResetReceipt = false;
  const unsaved = new Map();
  const unsavedReports = [];
  const app = await openFeedFixture(t, {
    async prepare(engine, fixture) {
      const create = async (name, template) => (await engine.command({
        type: 'create_project', name, root: projectDirectory(fixture, name), ...(template ? { template } : {}),
      })).snapshot.selected;
      const work = await create('Attachment workflow');
      [node, sibling] = work.nodes;
      workflow = work.project;
      assistant = (await create('Attachment ComfyUI', 'comfyui')).project;
      const register = file => {
        const source = join(fixture, file);
        writeFileSync(source, file);
        return importAttachment(workflow.root, source, node.id);
      };
      oldFile = register('existing.txt');
      lateFile = register('pending.txt');
      newFile = register('later.txt');
      previewFile = register('preview.png');
    },
    attachments: {
      choose(projectId, nodeId) {
        assert.equal(projectId, workflow.id);
        assert.equal(nodeId, node.id);
        if (!choose) return [oldFile];
        return choose();
      },
      preview() { throw Error('Text attachments use the existing file panel'); },
    },
    onUnsaved(projectId, dirty) {
      unsaved.set(projectId, dirty);
      unsavedReports.push({ projectId, dirty });
    },
    inspectCommands: receipt => hideResetReceipt && receipt ? { id: receipt.id, status: 'unknown' } : receipt,
    comfyWorkspace(command) {
      assert.equal(command.projectId, assistant.id);
      if (command.type === 'bind') return { generation: 1 };
      if (command.type === 'layout') return null;
      if (command.type === 'runs') return { runs: [] };
      assert.equal(command.request.type, 'summary');
      return { runtime: { status: 'ready' } };
    },
  });
  const { click, evaluate, fill, poll, rpc } = app;
  const attach = '.session-attach';
  const resetButton = '.workflow-reset-action';
  const confirmReset = 'dialog[open] .modal-actions .danger-button';
  const canCheck = `document.querySelector('${confirmReset}')?.textContent === '核对重置结果'`;
  const chooseEnabled = () => evaluate("!document.querySelector('.session-attach').disabled");
  const attachments = () => evaluate("Array.from(document.querySelectorAll('[data-attachment-id]'),tile=>tile.dataset.attachmentId)");
  const openProject = name => click('#sidebar-project-list button,.project-card', name);
  const selectNode = id => click(`.react-flow__node[data-id="${id}"] h3`);
  await rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await click('.icon-rail button[aria-label="项目"]');
  await openProject(workflow.name);
  await selectNode(node.id);
  await click(attach);
  await poll(async () => (await attachments()).includes(oldFile.mixcatAttachment.artifact_id));
  await fill('#task-instruction', '已确认放弃的未发送文本');
  let release;
  choose = () => new Promise(resolve => { release = () => resolve([lateFile]); });
  await evaluate(`(() => {
    window.confirm = () => true;
    window.importAnimations = [];
    const animate = Element.prototype.animate;
    Element.prototype.animate = function(...args) {
      if (this.matches('.session-attachment-cue')) window.importAnimations.push(this.closest('[data-attachment-id]').dataset.attachmentId);
      return animate.apply(this,args);
    };
  })()`);
  await click(attach);
  await poll(() => release);
  await selectNode(sibling.id);
  assert.deepEqual(await attachments(), []);
  await click('.icon-rail button[aria-label="信息流"]');
  await poll(() => evaluate("!document.querySelector('.node-composer')"));
  await click('.icon-rail button[aria-label="项目"]');
  await openProject(assistant.name);
  await poll(() => evaluate("!!document.querySelector('.comfy-workspace .session-attach')"));
  assert.deepEqual(await attachments(), []);
  const blockedWhileChoosing = await evaluate("document.querySelector('.session-attach').disabled");
  assert.equal(unsaved.get(workflow.id), true, 'the original outstanding import keeps the native exit guard active');
  release();
  await poll(() => evaluate("!document.querySelector('.comfy-workspace .session-attach').disabled"));
  assert.equal(unsaved.get(workflow.id), true, 'a successful import remains unsent even before its session is reopened');
  const reportsBeforeReturn = unsavedReports.length;
  await openProject(workflow.name);
  await selectNode(node.id);
  assert.deepEqual(await attachments(), [lateFile.mixcatAttachment.artifact_id]);
  assert.equal(await evaluate(editorText('#task-instruction')), '');
  assert.equal(blockedWhileChoosing, true, 'another project cannot open a second native picker');
  assert.deepEqual(await evaluate('window.importAnimations'), [], 'returning to the original session uses the static import state');
  await click('[data-attachment-id] .attachment-remove-button');
  await poll(() => unsaved.get(workflow.id) === false);
  await t.test('the native exit guard stays active throughout the handoff', () => {
    assert.deepEqual(unsavedReports.slice(reportsBeforeReturn).filter(report => report.projectId === workflow.id).map(report => report.dirty),
      [false], 'only explicit removal releases the native exit guard');
  });

  release = undefined;
  await click(attach);
  await poll(() => release);
  await click('.workflow-reset-action');
  await click('dialog[open] button', '确认重置');
  await poll(() => evaluate("!document.querySelector('dialog[open]')"));
  assert.equal(await evaluate("document.querySelector('.session-attach').disabled"), true, 'reset keeps the outstanding native chooser exclusive');
  release();
  await poll(() => evaluate("!document.querySelector('.session-attach').disabled"));
  assert.deepEqual(await attachments(), [], 'a pre-reset import cannot reappear in the reset session');
  await poll(() => unsaved.get(workflow.id) === false);

  await t.test('a held destination snapshot keeps the import available for return', async () => {
    release = undefined;
    await click(attach);
    await poll(() => release);
    const destination = app.hold(command => command.type === 'snapshot' && command.projectId === assistant.id && !command.background, { before: true });
    await openProject(assistant.name);
    await destination.arrived;
    release();
    await poll(() => evaluate("!!document.querySelector('.react-flow') && !document.querySelector('.session-attach').disabled"));
    const attachedWhileLeaving = await attachments();
    destination.release();
    await poll(() => evaluate("!!document.querySelector('.comfy-workspace .session-attach')"));
    await openProject(workflow.name);
    await selectNode(node.id);
    assert.deepEqual(await attachments(), [lateFile.mixcatAttachment.artifact_id]);
    assert.deepEqual(attachedWhileLeaving, [], 'the departing draft does not consume a late result');
  });
  if ((await attachments()).length) await click('[data-attachment-id] .attachment-remove-button');

  await t.test('confirming a dismissed reset discards only the earlier pending import', async () => {
    release = undefined;
    await click(attach);
    await poll(() => release);
    await click(resetButton);
    hideResetReceipt = true;
    app.rejectCommitted(command => command.type === 'reset_workflow');
    await click('dialog[open] button', '确认重置');
    await poll(() => evaluate(canCheck));
    await click('dialog[open] button[aria-label="取消重置"]');
    await poll(() => evaluate("!document.querySelector('dialog[open]')"));
    release();
    await poll(chooseEnabled);
    const whileUnknown = await attachments();
    const newText = '核对期间录入的新消息';
    await fill('#task-instruction', newText);
    choose = () => [newFile];
    await click(attach);
    await poll(async () => (await attachments()).includes(newFile.mixcatAttachment.artifact_id));
    await click('.workflow-reset-action');
    await poll(() => evaluate(canCheck));
    hideResetReceipt = false;
    await click('dialog[open] button', '核对重置结果');
    await poll(() => evaluate("!document.querySelector('dialog[open]')"));
    assert.equal(await evaluate(editorText('#task-instruction')), newText);
    assert.deepEqual(await attachments(), [newFile.mixcatAttachment.artifact_id]);
    assert.deepEqual(whileUnknown, [], 'an unknown reset suspends the pre-reset receipt');
  });

  async function leaveProject() {
    await click('.icon-rail button[aria-label="信息流"]');
    await poll(() => evaluate("!document.querySelector('.node-composer')"));
  }
  async function reopenProject() {
    await click('.icon-rail button[aria-label="项目"]');
    await openProject(workflow.name);
    await selectNode(node.id);
  }

  const replacementTarget = `[data-attachment-id="${previewFile.mixcatAttachment.artifact_id}"]`;
  async function beginReselection() {
    choose = () => [previewFile];
    await click(attach);
    await click(`${replacementTarget} .attachment-preview-button`);
    release = undefined;
    choose = () => new Promise(resolve => { release = () => resolve([lateFile]); });
    await click('dialog[open] button', '重新选择');
    await poll(() => release);
  }

  await t.test('a removed replacement target stays removed across remount', async () => {
    await beginReselection();
    await click(`${replacementTarget} .attachment-remove-button`);
    await leaveProject();
    release();
    await reopenProject();
    await poll(chooseEnabled);
    await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    assert.deepEqual(await attachments(), []);
    await poll(() => unsaved.get(workflow.id) === false);
  });
  await t.test('an uncancelled replacement survives remount without restoring its old draft', async () => {
    await beginReselection();
    await fill('#task-instruction', '放弃的旧草稿');
    const animationCount = await evaluate('window.importAnimations.length');
    await leaveProject();
    release();
    await reopenProject();
    await poll(chooseEnabled);
    await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    assert.deepEqual(await attachments(), [lateFile.mixcatAttachment.artifact_id]);
    assert.equal(await evaluate(editorText('#task-instruction')), '');
    assert.deepEqual(await evaluate(`window.importAnimations.slice(${animationCount})`), []);
  });
  while ((await attachments()).length) await click('[data-attachment-id] .attachment-remove-button');

  await t.test('a successful reset remains fenced across a module remount until its actual receipt is confirmed', async () => {
    release = undefined;
    await click(attach);
    await poll(() => release);
    await click(resetButton);
    hideResetReceipt = true;
    app.rejectCommitted(command => command.type === 'reset_workflow');
    await click(confirmReset);
    await poll(() => evaluate(canCheck));
    await click('dialog[open] button[aria-label="取消重置"]');
    await leaveProject();
    release();
    await reopenProject();
    await poll(chooseEnabled);
    const attachedBeforeConfirmation = await attachments();
    await click(resetButton);
    const resumed = await evaluate(canCheck);
    hideResetReceipt = false;
    if (resumed) {
      await click(confirmReset);
      await poll(() => evaluate("!document.querySelector('dialog[open]')"));
    } else await click('dialog[open] button[aria-label="取消重置"]');
    assert.deepEqual(attachedBeforeConfirmation, []);
    assert.equal(resumed, true, 'the reopened reset dialog checks the existing command instead of resubmitting');
    assert.deepEqual(await attachments(), []);
    await poll(() => unsaved.get(workflow.id) === false);
  });
  while ((await attachments()).length) await click('[data-attachment-id] .attachment-remove-button');

  await t.test('a failed reset releases its pending import when the project is reopened', async () => {
    release = undefined;
    await click(attach);
    await poll(() => release);
    const execute = app.engine.command.bind(app.engine);
    app.engine.command = async (command, actionId) => {
      if (command.type === 'reset_workflow') throw Error('fixture reset rejected');
      return execute(command, actionId);
    };
    await click(resetButton);
    hideResetReceipt = true;
    await click(confirmReset);
    await poll(() => evaluate(canCheck));
    await click('dialog[open] button[aria-label="取消重置"]');
    await leaveProject();
    release();
    hideResetReceipt = false;
    await reopenProject();
    await poll(async () => (await attachments()).includes(lateFile.mixcatAttachment.artifact_id));
    assert.deepEqual(await attachments(), [lateFile.mixcatAttachment.artifact_id]);
  });
});
