import assert from 'node:assert/strict';
import test from 'node:test';
import { openFeedFixture } from './feed-electron-fixture.mjs';
import { editorText } from './human-review-electron-fixture.mjs';

const resetButton = '.workflow-reset-action';
const dialog = 'dialog[open][aria-label="重置工作流"]';
const confirm = `${dialog} .modal-actions .danger-button`;
const composer = '#task-instruction';
const draft = '等待核对的发布说明';
const resetCommand = command => command.type === 'reset_workflow';

async function openProject(t, onCommand, inspectCommands = true) {
  let project;
  const ui = await openFeedFixture(t, { subscribeApp: true, inspectCommands, onCommand, async prepare(engine) {
    project = (await engine.command({ type: 'create_demo' })).snapshot.selected.project;
  } });
  await ui.click('.icon-rail button', '项目');
  await ui.click('#sidebar-project-list button', project.name);
  await ui.poll(() => ui.evaluate(`!!document.querySelector('${resetButton}')`));
  return { ...ui, project };
}

async function key(ui, key, code, windowsVirtualKeyCode, modifiers = 0) {
  const event = { key, code, windowsVirtualKeyCode, modifiers };
  await ui.rpc('Input.dispatchKeyEvent', { type: 'keyDown', ...event, ...(key === 'Enter' ? { text: '\r' } : {}) });
  await ui.rpc('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
}

test('015 explains why reset is disabled while a project command is awaiting its reply', async t => {
  const ui = await openProject(t);
  const held = ui.hold(command => command.type === 'pause', { before: true });
  await ui.click('.workbench-button-group button', '全部暂停');
  await held.arrived;
  await ui.poll(() => ui.evaluate(`document.querySelector('${resetButton}').disabled`));
  await ui.screenshot('015-reset-busy.png');
  const reason = await ui.evaluate(`(() => {
    const trigger = document.querySelector('${resetButton}');
    const reason = document.getElementById(trigger.getAttribute('aria-describedby'));
    return { tooltip: trigger.title, described: reason?.textContent, visible: !!reason?.getClientRects().length };
  })()`);
  assert.deepEqual(reason, { tooltip: '请等待当前操作完成。', described: '请等待当前操作完成。', visible: true });
  held.release();
  await ui.poll(() => ui.evaluate(`(() => {
    const trigger = document.querySelector('${resetButton}');
    return !trigger.disabled && !trigger.hasAttribute('aria-describedby') && !document.querySelector('.workflow-reset-reason');
  })()`));
});

test('015 keeps reset feedback in the confirmation and preserves the session through a rejected submission', async t => {
  const resets = [];
  const ui = await openProject(t, (command, actionId) => { if (resetCommand(command)) resets.push(actionId); });
  const { project, engine, click, evaluate, poll } = ui;
  const state = async () => (await engine.command({ type: 'snapshot', projectId: project.id, background: true })).snapshot.selected;
  const unrelated = '暂停操作暂时无法完成';
  ui.rejectNext(command => command.type === 'pause', unrelated);
  await click('.workbench-button-group button', '全部暂停');
  await poll(() => evaluate(`document.querySelector('.error-banner')?.textContent.includes('${unrelated}')`));
  await engine.command({ type: 'send_message', projectId: project.id, nodeId: 'plan', mode: 'demo', input: [{ type: 'text', text: '发布方案已进入会话。' }] });
  await poll(async () => { const current = await state(); return current.tasks.length > 0 && current.tasks.every(task => task.status === 'completed'); });
  await click('.react-flow__node[data-id=plan] h3');
  await ui.fill(composer, draft);
  const original = await state();
  assert(original.conversation.length > 0, 'the fixture has saved history before reset');
  await ui.rpc('Emulation.setDeviceMetricsOverride', { width: 1100, height: 720, deviceScaleFactor: 1, mobile: false });
  await ui.rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await click(resetButton);
  await poll(() => evaluate(`document.activeElement?.closest('${dialog}') && document.activeElement.textContent === '取消'`));
  const layout = await evaluate(`(() => {
    const panel = document.querySelector('${dialog}'), style = getComputedStyle(panel);
    const rect = panel.getBoundingClientRect(), footer = panel.querySelector('.modal-actions').getBoundingClientRect();
    return { width: rect.width, margin: Math.min(rect.left, innerWidth - rect.right, rect.top, innerHeight - rect.bottom),
      footerInside: footer.bottom <= rect.bottom, motion: style.animationDuration, backdrop: getComputedStyle(panel, '::backdrop').animationDuration };
  })()`);
  assert(layout.width === 480 && layout.margin >= 24 && layout.footerInside);
  assert.equal(layout.motion, '0.16s');
  assert.equal(layout.backdrop, '0.16s');
  await ui.screenshot('015-reset-preview.png');
  assert.equal(await evaluate(`!!document.querySelector('${dialog} [role=alert]')`), false, 'an unrelated error is absent inside the confirmation');
  await ui.rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  assert.equal(await evaluate(`getComputedStyle(document.querySelector('${dialog}')).animationName`), 'none');
  await key(ui, 'Escape', 'Escape', 27);
  await poll(() => evaluate(`!document.querySelector('${dialog}') && document.activeElement?.matches('${resetButton}')`));
  assert.deepEqual((await state()).conversation, original.conversation);
  assert.equal(await evaluate(editorText(composer)), draft);
  await click('.error-banner button[aria-label="关闭错误提示"]');
  await poll(() => evaluate("!document.querySelector('.error-banner')"));

  await click(resetButton);
  const held = ui.hold(resetCommand, { before: true });
  await click(confirm);
  await held.arrived;
  await poll(() => evaluate(`document.querySelector('${confirm}')?.textContent === '重置中…'`));
  assert(await evaluate(`document.activeElement?.matches('${confirm}') && document.activeElement.getAttribute('aria-disabled') === 'true'`), 'the pending confirmation stays focused');
  await key(ui, 'Enter', 'Enter', 13);
  await key(ui, 'Escape', 'Escape', 27);
  assert(await evaluate(`!!document.querySelector('${dialog}')`));
  assert.equal(resets.length, 1, 'pending reset ignores repeated activation');
  await ui.screenshot('015-reset-working.png');
  const rejected = '会话记录暂时无法写入，请检查项目目录权限。';
  const execute = engine.command.bind(engine);
  let rejectReset = true;
  engine.command = async (command, actionId) => {
    if (rejectReset && resetCommand(command)) { rejectReset = false; throw Error(rejected); }
    return execute(command, actionId);
  };
  held.release();
  await poll(() => evaluate(`document.querySelector('${dialog} [role=alert]')?.textContent === '${rejected}'`));
  assert(await evaluate(`document.activeElement?.matches('${confirm}') && !document.activeElement.disabled && !document.activeElement.hasAttribute('aria-disabled')`));
  assert(await evaluate(`(() => {
    const panel = document.querySelector('${dialog}');
    return panel.querySelector('[role=alert]').getBoundingClientRect().bottom <= panel.querySelector('.modal-actions').getBoundingClientRect().top;
  })()`));
  assert(await evaluate(`!document.querySelector('.error-banner')?.textContent.includes('${rejected}')`));
  assert.deepEqual((await state()).tasks, original.tasks);
  assert.deepEqual((await state()).conversation, original.conversation);
  assert.equal(await evaluate(editorText(composer)), draft);
  await ui.screenshot('015-reset-error.png');
  ui.rejectCommitted(resetCommand);
  await key(ui, 'Enter', 'Enter', 13);
  await poll(() => evaluate(`!document.querySelector('${dialog}') && document.activeElement?.matches('${resetButton}') && ${editorText(composer)} === ''`)).catch(async error => {
    await ui.screenshot('015-reset-after-retry.png');
    const rendered = await evaluate(`({
      dialog: document.querySelector('${dialog}')?.textContent,
      active: document.activeElement?.getAttribute('class'),
      resetDisabled: document.querySelector('${resetButton}').disabled,
      draft: ${editorText(composer)}
    })`);
    assert.fail(`${error.message}: ${JSON.stringify({ rendered, resets: resets.length, tasks: (await state()).tasks.length })}`);
  });
  assert.deepEqual((await state()).conversation, []);
  assert.deepEqual((await state()).tasks, []);
  assert.equal(resets.length, 2, 'a successful receipt avoids a second reset after a lost reply');
  assert.notEqual(resets[0], resets[1], 'a verified rejection allows a fresh attempt');
});

test('015 checks an unconfirmed reset without resubmitting and preserves input made after dismissal', async t => {
  let resets = 0, inspections = 0, hideReceipt = true;
  const ui = await openProject(t, command => { if (resetCommand(command)) resets++; }, receipt => {
    inspections++;
    return hideReceipt ? { id: receipt.id, status: 'unknown' } : receipt;
  });
  const { click, evaluate, fill, poll } = ui;
  await click('.react-flow__node[data-id=implement] h3');
  await fill(composer, '未修改的执行节点输入');
  await click('.react-flow__node[data-id=plan] h3');
  await fill(composer, draft);
  await click(resetButton);
  ui.rejectCommitted(resetCommand);
  await click(confirm);
  const canCheck = `document.querySelector('${confirm}')?.textContent === '核对重置结果'`;
  await poll(() => evaluate(canCheck));
  assert(await evaluate(`document.querySelector('${dialog} .workflow-reset-description').textContent.includes('上一次重置的结果')`));
  assert.equal(resets, 1);
  await click(confirm);
  await poll(() => inspections === 2 && evaluate(canCheck));
  assert.equal(resets, 1, 'an unavailable receipt never sends a second destructive command');
  await key(ui, 'Escape', 'Escape', 27);
  await poll(() => evaluate(`!document.querySelector('${dialog}')`));
  const newInput = '核对回执期间新录入的内容';
  await fill(composer, newInput);
  await click(resetButton);
  await poll(() => evaluate(canCheck));
  hideReceipt = false;
  await click(confirm);
  await poll(() => inspections === 3 && evaluate(`!document.querySelector('${dialog}')`));
  assert.equal(resets, 1);
  assert.equal(await evaluate(editorText(composer)), newInput);
  await click('.react-flow__node[data-id=implement] h3');
  assert.equal(await evaluate(editorText(composer)), '');
});

test('039 returns focus through layered closing and 055 preserves input across a 320 px drawer', async t => {
  const ui = await openProject(t);
  const { click, evaluate, poll } = ui;
  await ui.rpc('Emulation.setDeviceMetricsOverride', { width: 1100, height: 720, deviceScaleFactor: 1.25, mobile: false });
  await click('.react-flow__node[data-id=plan] h3');
  await ui.fill(composer, draft);
  const selectedTitle = await evaluate("document.querySelector('.session-node-title h2').textContent");
  await click(resetButton);
  await click(`${dialog} button[aria-label="取消重置"]`);
  await poll(() => evaluate(`!document.querySelector('${dialog}') && document.activeElement?.matches('${resetButton}')`));
  await click('button[aria-label="收起节点详情"]');
  await poll(() => evaluate(`document.querySelector('#node-details-drawer').hidden && document.activeElement?.getAttribute('aria-label') === '展开节点详情'`));
  await click('button[aria-label="展开节点详情"]');
  await poll(() => evaluate("document.activeElement?.matches('#tab-conversation')"));
  assert.equal(await evaluate(editorText(composer)), draft);
  await evaluate("document.querySelector('.drawer-resizer').focus()");
  for (let i = 0; i < 5; i++) await key(ui, 'ArrowRight', 'ArrowRight', 39);
  await poll(() => evaluate("document.querySelector('#node-details-drawer').getBoundingClientRect().width === 320"));
  await ui.rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await evaluate("document.querySelector('#tab-conversation').focus()");
  const tabs = '.detail-tabs[role=tablist]';
  assert(await evaluate(`(() => {
    const list = document.querySelector('${tabs}');
    const line = getComputedStyle(list, '::after');
    return line.height === '2px' && line.transitionDuration === '0.16s'
      && [...list.querySelectorAll('button')].every(tab => tab.getBoundingClientRect().height >= 32);
  })()`));
  await key(ui, 'End', 'End', 35);
  await poll(() => evaluate("document.activeElement?.matches('#tab-panels[aria-selected=true]') && !document.querySelector('#node-panels-panel').hidden"));
  await key(ui, 'Tab', 'Tab', 9);
  assert(await evaluate("!!document.activeElement.closest('#node-panels-panel')"));
  await ui.screenshot('055-node-panels-320.png');
  await key(ui, 'Tab', 'Tab', 9, 8);
  assert(await evaluate("document.activeElement?.matches('#tab-panels')"));
  await key(ui, 'Home', 'Home', 36);
  await poll(() => evaluate("document.activeElement?.matches('#tab-conversation[aria-selected=true]') && !document.querySelector('#node-conversation-panel').hidden"));
  await key(ui, 'Tab', 'Tab', 9);
  assert(await evaluate("!!document.activeElement.closest('#node-conversation-panel') && document.querySelector('#node-config-panel').hidden && document.querySelector('#node-panels-panel').hidden"));
  assert.equal(await evaluate("document.querySelector('.session-node-title h2').textContent"), selectedTitle);
  assert.equal(await evaluate(editorText(composer)), draft);
  await ui.rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  assert.equal(await evaluate(`getComputedStyle(document.querySelector('${tabs}'), '::after').transitionDuration`), '0s');
  await ui.screenshot('055-node-conversation-320.png');
});
