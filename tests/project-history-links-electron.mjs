import assert from 'node:assert/strict';
import { renameSync } from 'node:fs';
import { join } from 'node:path';
import { editorText } from './human-review-electron-fixture.mjs';
import test from 'node:test';
import { itemLink, itemNumber } from '../src/shared/project-items.ts';
import { projectDirectory } from '../src/core/paths.ts';
import { openFeedFixture } from './feed-electron-fixture.mjs';
import { openWorkflowCanvasMenu } from './workflow-menu-electron-fixture.mjs';

async function seedHistory(engine, fixture, duplicateName) {
  const project = (await engine.command({ type: 'create_project', root: projectDirectory(fixture, 'history-project'), name: '交接记录验收' })).snapshot.selected.project;
  const createItem = async input => (await engine.command({ type: 'update_project_item', projectId: project.id,
    input: { operation: 'create', request_id: crypto.randomUUID(), ...input } })).projectItem.item;
  const issue = await createItem({ kind: 'issue', title: '校对交接材料' });
  const targetIssue = await createItem({ kind: 'issue', title: '核对第二份材料' });
  await createItem({ kind: 'document', title: '校对说明', path: 'docs/first/校对说明.md', body: '# 第一份说明' });
  const targetDocument = await createItem({ kind: 'document', title: '校对说明', path: 'docs/second/校对说明.md', body: '# 第二份说明' });
  await createItem({ kind: 'document', title: '校对笔记', path: 'docs/校对笔记.md', body: `# 交接提纲\n\n${itemLink(project.id, targetDocument)}\n\n[缺失资料](mixcat://${project.id}/document/missing-record)` });

  const state = engine.states.get(project.id), [source, target, archived] = state.nodes;
  if (duplicateName) {
    source.name = duplicateName;
    target.name = duplicateName;
  }
  await engine.command({ type: 'delete_node', projectId: project.id, nodeId: archived.id });
  const archiveRecipient = duplicateName ? 'archive-recipient' : target.id;
  if (duplicateName) {
    await engine.command({ type: 'save_node', projectId: project.id, node: {
      id: archiveRecipient, name: `${archived.name}（已移除）`, instructions: '接收此前的核对材料。',
      tools: [], resultSchema: {}, position: { x: 360, y: 320 },
    } });
  }
  const at = '2026-11-20T08:00:00.000Z', taskId = 'saved-source';
  state.tasks.push({ id: taskId, nodeId: source.id, nodeSnapshot: source, status: 'completed', instruction: '整理校对材料', attempt: 1,
    input: '', result: null, error: null, createdAt: at, finishedAt: at, threadId: null, turnId: null, runId: 'saved-run', terminal: null,
    workContext: { primary_issue_id: issue.id, references: [], observed: [] } });
  function entry(id, nodeId, direction, text, extras = {}) {
    state.conversation.push({ id, seq: state.conversation.length + 1, nodeId, taskId: null, threadId: null, turnId: null, itemId: null,
      source: { kind: 'node', nodeId }, direction, text, content: text, createdAt: at, ...extras });
  }
  entry('request', source.id, 'input', '请准备两份校对材料', { taskId, source: { kind: 'user' } });
  const execution = { taskId, threadId: 'saved-thread', turnId: 'saved-turn' };
  entry('tool', source.id, 'event', '命令已完成', { ...execution, status: 'completed', content: { type: 'commandExecution', command: 'read-article-'.repeat(80), status: 'completed' } });
  for (const [index, messageId] of ['original-first', 'original-second'].entries()) {
    const content = `第 ${index + 1} 份交接 · ${itemLink(project.id, targetDocument)}`;
    state.messages.push({ accepted: true, message_id: messageId, target_task_id: `waiting-${index}`, accepted_at: at, sourceTaskId: taskId,
      fromNodeId: source.id, fromName: source.name, toNodeId: target.id, toName: target.name,
      request: { request_id: messageId, to_node_id: target.id, content, reason: '校对交接' }, threadId: 'saved-thread', turnId: 'saved-turn', callId: messageId, attachments: [], edgeSnapshot: null });
    state.tasks.push({ ...state.tasks[0], id: `waiting-${index}`, nodeId: target.id, nodeSnapshot: target, instruction: '核对交接记录',
      workContext: { primary_issue_id: index ? targetIssue.id : issue.id, references: [], observed: [] } });
    entry(messageId, source.id, 'event', '发送消息', { ...execution, messageId, content: { type: 'messageSent' } });
  }
  entry('receive-second', target.id, 'input', '收到第二份交接', { taskId: 'waiting-1', source: { kind: 'node', nodeId: source.id, name: source.name }, messageId: 'original-second', replyTo: 'original-first' });
  entry('receive-only', archiveRecipient, 'input', '保留的接收记录', { source: { kind: 'node', nodeId: archived.id, name: archived.name }, messageId: 'unavailable-origin' });
  entry('archived-reply', archived.id, 'output', '归档节点保留的回复');
  if (duplicateName) {
    entry('same-name-reply', target.id, 'output', '另一个核对节点的回复');
    entry('previous-name-reply', source.id, 'output', '之前的名称仍随原消息保留', { source: { kind: 'node', nodeId: source.id, name: '旧版核对节点' } });
  }
  return { project, source, target, archived, targetDocument };
}

test('same-name history sources keep stable node identities and original navigation', async t => {
  let saved;
  const name = '原始材料来源与完整性核对';
  const { click, evaluate, poll, rpc, screenshot } = await openFeedFixture(t, {
    nativeFactory() { assert.fail('Inspecting identities must not start Codex'); },
    async prepare(engine, fixture) { saved = await seedHistory(engine, fixture, name); },
  });
  const { project, source, target, archived } = saved;
  const press = async (key, code) => {
    for (const type of ['keyDown', 'keyUp']) {
      await rpc('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: code });
    }
  };
  const details = id => click(`.react-flow__node[data-id="${id}"] h3`);
  const detailMark = () => evaluate(`(() => {
    const title = document.querySelector('.session-node-title');
    const avatar = title.querySelector('.node-avatar'), dot = title.querySelector('.node-status-dot');
    if (!avatar || !dot) return null;
    const mark = avatar.getBoundingClientRect(), point = dot.getBoundingClientRect();
    return {
      width: mark.width, height: mark.height, shape: avatar.dataset.shape, glyph: avatar.textContent,
      corner: point.left >= mark.left + 20 && point.top <= mark.top + 2,
      hidden: avatar.getAttribute('aria-hidden'), focusable: avatar.tabIndex >= 0,
      colorDuration: getComputedStyle(dot, '::before').transitionDuration,
    };
  })()`);
  await click('button[aria-label="项目"]');
  await click('#sidebar-project-list button', project.name);
  await details(source.id);
  await rpc('Emulation.setDeviceMetricsOverride', { width: 1100, height: 720, deviceScaleFactor: 1.25, mobile: false });
  await evaluate("document.querySelector('.drawer-resizer').focus()");
  for (let step = 0; step < 5; step++) await press('ArrowRight', 39);
  await poll(() => evaluate("document.querySelector('#node-details-drawer').getBoundingClientRect().width === 320"));
  const mark = await detailMark();
  assert(mark && mark.width === 32 && mark.height === 32 && mark.corner && !mark.focusable);
  assert.equal(mark.hidden, 'true');
  assert.equal(mark.glyph, '原');
  assert.equal(mark.colorDuration, '0.12s');
  for (const theme of ['light', 'dark', 'violet']) {
    await evaluate(`document.documentElement.dataset.theme=${JSON.stringify(theme)}`);
    assert.deepEqual(await detailMark(), mark);
  }
  await evaluate(`document.querySelector('.session-node-status .node-status-dot').addEventListener('transitionrun', event => {
    if (event.pseudoElement === '::before' && event.propertyName === 'background-color') event.target.dataset.changed = '';
  })`);
  await click('.node-controls button', '暂停节点');
  await poll(() => evaluate("document.querySelector('.session-node-status').textContent === '已暂停' && !!document.querySelector('.session-node-status [data-changed]')"));
  assert.deepEqual(await detailMark(), mark);
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  assert.equal((await detailMark()).colorDuration, '0s');
  await screenshot('identity-detail-narrow.png');
  await rpc('Emulation.clearDeviceMetricsOverride');
  await details(target.id);
  const otherMark = await detailMark();
  assert.equal(otherMark.glyph, mark.glyph);
  await details(source.id);
  assert.equal((await detailMark()).shape, mark.shape);

  await openWorkflowCanvasMenu({ evaluate, poll, rpc });
  await click('[role=menuitem]', '项目会话历史');
  await poll(() => evaluate('!!document.querySelector("dialog[open] .project-timeline")'));
  const identity = id => evaluate(`(() => {
    const row = document.querySelector('dialog[open] .project-timeline [data-entry-id="${id}"]');
    const image = row.querySelector('.timeline-identity');
    return {shape:image.dataset.shape, width:image.getBoundingClientRect().width, id:row.querySelector('.node-source-id')?.textContent,
      text:row.querySelector('.feed-meta').textContent, animation:getComputedStyle(image).animationName};
  })()`);
  const left = await identity('receive-second'), right = await identity('same-name-reply');
  assert.equal(left.id, source.id);
  assert.equal(right.id, target.id);
  assert.equal(left.shape, mark.shape);
  assert.equal(right.shape, otherMark.shape);
  assert.equal(left.width, 24);
  assert.equal(left.animation, 'none');
  const removed = await identity('receive-only');
  assert.match(removed.text, new RegExp(`${archived.name} → ${archived.name}（已移除）[\\s\\S]*来源已移除`));
  const oldName = await identity('previous-name-reply');
  assert.match(oldName.text, /旧版核对节点/);
  assert.equal(oldName.id, source.id);
  await evaluate(`document.querySelector('dialog[open] [data-entry-id="receive-only"]').scrollIntoView({ block: 'center' })`);
  await screenshot('history-identities.png');
  await click('dialog[open] [data-entry-id=receive-second] button[data-reply-to=original-second]');
  await poll(() => evaluate("document.activeElement?.dataset.entryId === 'original-second'"));
});

test('020 keeps the terminal execution disclosure and its position in the project history', async t => {
  let project;
  const ui = await openFeedFixture(t, {
    nativeFactory() { assert.fail('Opening saved tool records must not start Codex'); },
    async prepare(engine, fixture) {
      const saved = await seedHistory(engine, fixture);
      project = saved.project;
      await engine.command({ type: 'delete_node', projectId: project.id, nodeId: saved.source.id });
      const { conversation, tasks } = engine.states.get(project.id);
      const first = conversation.find(entry => entry.id === 'tool');
      first.content = { ...first.content, command: '读取第一份校对资料' };
      conversation.splice(conversation.indexOf(first) + 1, 0, { ...first, id: 'second-completed-tool',
        text: '已完成结果：\n' + '核对资料内容。\n'.repeat(18),
        content: { type: 'commandExecution', command: '检查第二份资料', status: 'completed' } });
      const tail = conversation.at(-1);
      for (let index = 1; index <= 18; index++) conversation.push({ ...tail, id: `history-tail-${index}`, text: `后续记录 ${index}。${'保持项目历史中的阅读位置。'.repeat(10)}` });
      const running = { ...tasks[0], id: 'running-between-tools', nodeId: saved.target.id, nodeSnapshot: saved.target,
        status: 'running', threadId: 'current-thread', turnId: 'current-turn', finishedAt: undefined };
      tasks.push(running);
      for (const [id, command] of [['current-tool-1', '读取当前资料'], ['current-tool-2', '检查当前资料']]) {
        conversation.push({ ...first, id, nodeId: running.nodeId, source: { kind: 'node', nodeId: running.nodeId },
          taskId: running.id, threadId: running.threadId, turnId: running.turnId, content: { ...first.content, command } });
      }
      conversation.forEach((entry, index) => { entry.seq = index + 1; });
    },
  });
  const { click, evaluate, poll, rpc, pressKey: key, screenshot } = ui;
  await rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await click('.icon-rail button[aria-label="项目"]');
  await click('#sidebar-project-list button', project.name);
  await openWorkflowCanvasMenu(ui);
  await click('[role=menuitem]', '项目会话历史');
  const timeline = 'dialog[open] .project-timeline';
  const group = `${timeline} .execution-log:has([data-entry-id=second-completed-tool])`;
  const summary = `${group} > summary`;
  const summaryExpression = `document.querySelector(${JSON.stringify(summary)})`;
  await poll(() => evaluate(`!!${summaryExpression}?.getClientRects().length`));
  const runningStyle = await evaluate(`(() => {
    const group = document.querySelector('${timeline} .execution-log:has([data-entry-id=current-tool-2])');
    const header = group.querySelector('summary');
    return { historical: group.classList.contains('workspace-disclosure'), firstIcon: header.firstElementChild.tagName,
      arrow: getComputedStyle(header.querySelector('svg')).transitionDuration };
  })()`);
  assert.deepEqual(runningStyle, { historical: false, firstIcon: 'svg', arrow: '0.12s' });
  const sample = () => evaluate(`(() => {
    const viewport = document.querySelector('${timeline}'), header = ${summaryExpression};
    return { top: header.getBoundingClientRect().top - viewport.getBoundingClientRect().top, scrollTop: viewport.scrollTop,
      open: header.parentElement.open, focus: document.activeElement === header,
      height: header.getBoundingClientRect().height,
      border: getComputedStyle(header).borderTopWidth, radius: getComputedStyle(header).borderTopLeftRadius,
      arrow: getComputedStyle(header.querySelector('svg')).transitionDuration,
      content: getComputedStyle(header.parentElement, '::details-content').transitionDuration };
  })()`);
  await evaluate(`(() => {
    const viewport = document.querySelector('${timeline}'), header = ${summaryExpression};
    viewport.scrollTop += header.getBoundingClientRect().top - viewport.getBoundingClientRect().top - 24;
    header.focus({ preventScroll: true });
  })()`);
  const before = await sample();
  assert(before.open && before.focus && before.scrollTop > 0);
  assert.equal(before.border, '1px');
  assert.equal(before.radius, '8px');
  assert(before.height >= 36 && before.arrow === '0.15s' && before.content.split(', ').every(duration => duration === '0.15s'),
    `completed history groups use the same 36 px trigger and 150 ms motion: ${JSON.stringify(before)}`);
  await key(' ', 'Space', 32);
  await poll(async () => !(await sample()).open).catch(async error => {
    assert.fail(`${error.message}: Space left the disclosure in state ${JSON.stringify(await sample())}`);
  });
  await evaluate(`Promise.all(${summaryExpression}.parentElement.getAnimations({subtree:true}).map(effect => effect.finished.catch(() => {})))`);
  const collapsed = await sample();
  assert(collapsed.focus);
  assert(Math.abs(collapsed.top - before.top) <= 1 && collapsed.scrollTop === before.scrollTop, JSON.stringify({ before, collapsed }));
  await screenshot('020-history-group-collapsed.png');
  await key('Enter', 'Enter', 13);
  await poll(async () => (await sample()).open);
  await evaluate(`Promise.all(${summaryExpression}.parentElement.getAnimations({subtree:true}).map(effect => effect.finished.catch(() => {})))`);
  await key('Tab', 'Tab', 9);
  const tool = `${group} [data-entry-id=tool] .native-tool`;
  const toolExpression = `document.querySelector(${JSON.stringify(tool)})`;
  assert(await evaluate(`document.activeElement === ${toolExpression}.firstElementChild`));
  await key(' ', 'Space', 32);
  await poll(() => evaluate(`${toolExpression}.open`));
  await evaluate(`Promise.all(${toolExpression}.getAnimations({subtree:true}).map(effect => effect.finished.catch(() => {})))`);
  assert(await evaluate(`${toolExpression}.querySelector('.native-output').getClientRects().length > 0`));
  await screenshot('020-history-group-open.png');
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  const reduced = await sample();
  assert.equal(reduced.arrow, '0s');
  assert.equal(reduced.content, '0s');
  await evaluate(`${summaryExpression}.focus({ preventScroll: true })`);
  await key(' ', 'Space', 32);
  const withoutMotion = await sample();
  assert(!withoutMotion.open && withoutMotion.focus && Math.abs(withoutMotion.top - before.top) <= 1);

  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await rpc('Emulation.setDeviceMetricsOverride', { width: 860, height: 720, deviceScaleFactor: 1.25, mobile: false });
  await poll(() => evaluate('innerWidth === 860'));
  const outlineColors = new Set();
  for (const theme of ['light', 'dark', 'violet']) {
    outlineColors.add(await evaluate(`(() => {
      document.documentElement.dataset.theme = '${theme}';
      return getComputedStyle(${summaryExpression}).outlineColor;
    })()`));
  }
  assert.equal(outlineColors.size, 3);
  await evaluate("document.documentElement.dataset.theme = 'dark'");
  await click(`${timeline} [data-entry-id=receive-second] button[data-reply-to=original-second]`);
  await poll(() => evaluate("document.activeElement?.dataset.entryId === 'original-second'")).catch(async error => {
    const location = await evaluate(`(() => ({ row: document.querySelector('${timeline} .is-located')?.dataset.entryId,
      expanded: ${summaryExpression}?.parentElement.open, activeElement: document.activeElement?.outerHTML.slice(0, 280) }))()`);
    assert.fail(`${error.message}: ${JSON.stringify(location)}`);
  });
  await evaluate(`Promise.all(${summaryExpression}.parentElement.getAnimations({subtree:true}).map(effect => effect.finished.catch(() => {})))`);
  assert(await evaluate(`(() => {
    const row = document.activeElement.getBoundingClientRect(), viewport = document.querySelector('${timeline}').getBoundingClientRect();
    return ${summaryExpression}.parentElement.open && row.top >= viewport.top && row.bottom <= viewport.bottom;
  })()`));
  await screenshot('020-history-located-dark.png');
});

test('partial project history remains readable and stops retrying after opening a saved resource', async t => {
  let saved;
  const attempts = [];
  const ui = await openFeedFixture(t, {
    nativeFactory() { assert.fail('The fixture handles paging without a native session.'); },
    async prepare(engine, fixture) {
      saved = await seedHistory(engine, fixture);
      const { source, target, project } = saved;
      source.threads[project.mode] = 'history-source';
      target.threads[project.mode] = 'history-target';
      const reply = engine.states.get(project.id).conversation.find(entry => entry.id === 'archived-reply');
      reply.content = { type: 'resource_link', name: '原始校对资料', uri: 'https://example.invalid/review' };
      const dispatch = engine.command.bind(engine);
      engine.command = async command => {
        if (command.type !== 'read_history') return dispatch(command);
        attempts.push(command.nodeId);
        const reply = await dispatch({ type: 'snapshot', projectId: command.projectId });
        return { ...reply, historyPending: true };
      };
    },
  });
  const { click, evaluate, poll, rpc } = ui;
  await click('button[aria-label="项目"]');
  await click('#sidebar-project-list button', saved.project.name);
  await openWorkflowCanvasMenu({ evaluate, poll, rpc });
  attempts.length = 0;
  await click('[role=menuitem]', '项目会话历史');
  await poll(() => evaluate('!!document.querySelector("dialog[open] .inline-warning")'));
  assert.deepEqual(attempts, [saved.source.id, saved.target.id]);
  assert.match(await evaluate('document.querySelector("dialog[open] .inline-warning").textContent'), /已保存的记录仍可查看/);
  assert.match(await evaluate('document.querySelector("dialog[open] .inline-warning").textContent'), /等待原生历史/);
  assert.match(await evaluate('document.querySelector("dialog[open] .project-timeline").textContent'), /请准备两份校对材料[\s\S]*收到第二份交接/);

  const delayed = ui.hold(command => command.type === 'read_history' && command.nodeId === saved.source.id);
  await click('dialog[open] .project-history-feedback button', '重试补齐');
  await delayed.arrived;
  await click('dialog[open] .project-timeline .resource-actions button', '原始校对资料');
  await poll(() => evaluate('!document.querySelector("dialog[open]") && !!document.querySelector("#node-panels-panel:not([hidden])")'));
  delayed.release();
  await poll(() => evaluate(`[...document.querySelectorAll('button')].some(button => button.textContent.trim() === '重置工作流' && !button.disabled)`));
  assert.deepEqual(attempts, [saved.source.id, saved.target.id, saved.source.id]);
});

test('064 and 078 keep saved execution records readable and retry only missing native history', async t => {
  let saved, readsForTarget = 0, betweenSavedTools;
  const attempts = [], nativeCalls = [];
  const failure = '原生历史连接已中断。';
  const repeatFailure = '原生历史读取超时，请重试。';
  const disconnect = '读取期间原生连接关闭。';
  const restored = '补齐的第二份交接原生记录';
  const ui = await openFeedFixture(t, {
    onCommand(command) { if (command.type === 'read_history') attempts.push(command.nodeId); },
    nativeFactory: ({ onDisconnect }) => ({
      async connect() {}, async close() {},
      async rpc(method, params) {
        nativeCalls.push(method);
        if (method !== 'thread/items/list') return {};
        if (params.threadId === 'saved-thread') return { data: [], nextCursor: null };
        assert.equal(params.threadId, 'target-thread');
        readsForTarget++;
        if (readsForTarget === 1) throw Error(failure);
        if (readsForTarget === 2) throw Error(repeatFailure);
        if (readsForTarget === 3) {
          onDisconnect(disconnect);
          throw Error(disconnect);
        }
        return { data: [
          { turnId: 'saved-turn', startedAtMs: betweenSavedTools, completedAtMs: betweenSavedTools,
            item: { id: 'concurrent-tool', type: 'commandExecution', command: '并行核对资料', status: 'completed' } },
          { turnId: 'saved-turn', startedAtMs: Date.parse('2026-11-20T08:59:00Z'), completedAtMs: Date.parse('2026-11-20T08:59:30Z'),
            item: { id: 'earlier-tool', type: 'commandExecution', command: '核验资料', status: 'completed' } },
          { turnId: 'saved-turn', startedAtMs: Date.parse('2026-11-20T09:30:00Z'),
            item: { id: 'restored-note', type: 'agentMessage', text: restored } },
        ], nextCursor: null };
      },
    }),
    async prepare(engine, fixture) {
      saved = await seedHistory(engine, fixture);
      const { source, target, project } = saved;
      source.threads[project.mode] = 'saved-thread';
      target.threads[project.mode] = 'target-thread';
      const { conversation } = engine.states.get(project.id);
      const tool = conversation.find(entry => entry.id === 'tool');
      tool.content.command = '核验资料';
      const index = conversation.indexOf(tool);
      conversation.splice(index + 1, 0, { ...tool, id: 'saved-tool-followup' },
        { ...tool, id: 'same-turn-retry', resumeActionId: 'retry-1' });
      const base = Date.parse('2026-11-20T08:00:00Z');
      betweenSavedTools = base + (index * 2 + 1) * 60_000;
      conversation.forEach((entry, offset) => { entry.createdAt = new Date(base + offset * 120_000).toISOString(); });
      conversation.push({ ...tool, id: 'second-thread-tool', nodeId: target.id, threadId: 'target-thread', taskId: null,
        source: { kind: 'node', nodeId: target.id }, createdAt: '2026-11-20T09:00:00.000Z' });
      conversation.forEach((entry, offset) => { entry.seq = offset + 1; });
    },
  });
  const { click, evaluate, poll, rpc, screenshot, pressKey: key } = ui;
  const { project, source, target } = saved;
  const modal = 'dialog[aria-label="项目会话历史"][open]';
  const feedback = `${modal} .inline-warning`;
  const retry = `${feedback} button`;
  const timeline = `${modal} .project-timeline`;
  const bySelector = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const openHistory = async () => {
    await openWorkflowCanvasMenu(ui);
    await click('[role=menuitem]', '项目会话历史');
  };
  await rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
  await click('button[aria-label="项目"]');
  await click('#sidebar-project-list button', project.name);
  await openHistory();
  await poll(() => evaluate(`!!${bySelector(feedback)}`));
  const warning = await evaluate(`${bySelector(feedback)}.textContent`);
  assert.ok(warning.includes(target.name) && warning.includes(failure), warning);
  assert.doesNotMatch(warning, /Error invoking remote method/);
  assert.deepEqual(attempts, [source.id, target.id]);

  const groupIds = () => evaluate(`['tool', 'saved-tool-followup', 'same-turn-retry', 'second-thread-tool'].map(id => {
    const group = ${bySelector(timeline)}.querySelector('[data-entry-id=' + id + ']').closest('.execution-log');
    return [...group.querySelectorAll('.execution-log-rows > [data-entry-id]')].map(entry => entry.dataset.entryId);
  })`);
  const groups = await groupIds();
  assert.deepEqual(groups, [['tool', 'saved-tool-followup'], ['tool', 'saved-tool-followup'], ['same-turn-retry'], ['second-thread-tool']]);
  for (const metrics of [{ width: 1100, height: 720, deviceScaleFactor: 1 }, { width: 880, height: 576, deviceScaleFactor: 1.25 }]) {
    await rpc('Emulation.setDeviceMetricsOverride', { ...metrics, mobile: false });
    await poll(() => evaluate(`innerWidth === ${metrics.width}`));
    assert(await evaluate(`(() => {
      const panel = ${bySelector(feedback)}, button = ${bySelector(retry)}, history = ${bySelector(timeline)};
      const { height, right } = button.getBoundingClientRect();
      return height === 32 && right <= innerWidth && panel.scrollWidth === panel.clientWidth
        && history.clientHeight > 0 && history.scrollHeight > history.clientHeight;
    })()`));
  }
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  assert(await evaluate(`getComputedStyle(${bySelector(modal)}).animationName === 'none'`));
  assert(await evaluate(`getComputedStyle(${bySelector(retry)}).transitionDuration === '0s'`));
  for (const theme of ['light', 'violet', 'dark']) {
    await evaluate(`document.documentElement.dataset.theme = '${theme}'`);
    await screenshot(`064-078-history-read-error-${theme}.png`);
  }

  const record = `${timeline} [data-entry-id=receive-only]`;
  await click(`${record} button`, '定位原消息');
  await poll(() => evaluate(`document.activeElement === ${bySelector(record)}`));
  assert.deepEqual(attempts, [source.id, target.id], 'locating a saved entry does not reload project history');

  const delayed = ui.hold(command => command.type === 'read_history' && command.nodeId === target.id, { before: true });
  await evaluate(`${bySelector(retry)}.focus()`);
  await key('Enter', 'Enter', 13);
  await delayed.arrived;
  assert(await evaluate(`document.activeElement === ${bySelector(retry)} && ${bySelector(retry)}.getAttribute('aria-disabled') === 'true'`));
  await key('Enter', 'Enter', 13);
  assert.deepEqual(attempts, [source.id, target.id, target.id]);
  assert.deepEqual(await groupIds(), groups);
  await screenshot('064-078-history-read-retrying.png');
  delayed.release();
  await poll(() => evaluate(`${bySelector(feedback)}.textContent.includes(${JSON.stringify(repeatFailure)})`));
  assert(await evaluate(`document.activeElement === ${bySelector(retry)}`));
  await key('Enter', 'Enter', 13);
  await poll(() => evaluate(`${bySelector(feedback)}?.textContent.includes(${JSON.stringify(disconnect)})`));
  assert(await evaluate(`document.activeElement === ${bySelector(retry)}`));

  const savedTool = `${timeline} [data-entry-id=second-thread-tool] .native-tool`;
  const splitTool = `${timeline} [data-entry-id=saved-tool-followup] .native-tool`;
  await click(`${savedTool} > summary`);
  await poll(() => evaluate(`${bySelector(savedTool)}.open`));
  await click(`${splitTool} > summary`);
  await poll(() => evaluate(`${bySelector(splitTool)}.open`));
  await evaluate(`window.savedHistoryTool = ${bySelector(savedTool)}; ${bySelector(retry)}.focus()`);
  await key('Enter', 'Enter', 13);
  await poll(() => evaluate(`!${bySelector(feedback)} && ${bySelector(timeline)}.textContent.includes(${JSON.stringify(restored)})`));
  assert(await evaluate(`document.activeElement === ${bySelector(`${modal} > [role=status]`)}`));
  assert.deepEqual(await groupIds(), [['tool'], ['saved-tool-followup'], groups[2], ['native:target-thread:saved-turn:earlier-tool', 'second-thread-tool']]);
  assert(await evaluate(`${bySelector(savedTool)} === window.savedHistoryTool && window.savedHistoryTool.open`));
  assert(await evaluate(`${bySelector(splitTool)}.open`), 'a tool stays open when a different node’s history splits its execution group');
  assert.deepEqual(attempts, [source.id, target.id, target.id, target.id, target.id]);
  assert.equal(await evaluate(`${bySelector(timeline)}.querySelectorAll('[data-entry-id="native:target-thread:saved-turn:restored-note"]').length`), 1);
  assert.equal(await evaluate(`${bySelector(timeline)}.querySelectorAll('[data-record-enter]').length`), 0);
  assert.ok(nativeCalls.every(method => ['account/read', 'thread/items/list'].includes(method)), JSON.stringify(nativeCalls));
  await evaluate(`${bySelector(timeline)}.scrollTop = ${bySelector(timeline)}.scrollHeight`);
  await screenshot('064-078-history-read-recovered.png');
});

test('project history and document references preserve the original targets', async t => {
  let saved;
  const app = await openFeedFixture(t, { nativeFactory() { assert.fail('Opening saved history must not start Codex'); },
    async prepare(engine, fixture) { saved = await seedHistory(engine, fixture); } });
  const { project, source, target, targetDocument } = saved;
  const { click, fill, evaluate, poll, rpc, screenshot } = app;
  await click('button[aria-label="项目"]'); await click('#sidebar-project-list button', project.name);
  await poll(() => evaluate('!!document.querySelector(".flow-wrap")'));
  const choose = title => click('.project-view-nav button', title);
  const key = async (key, windowsVirtualKeyCode) => {
    for (const type of ['keyDown', 'keyUp']) await rpc('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode, ...(key === 'Enter' && type === 'keyDown' ? { text: '\r' } : {}) });
  };
  const openHistory = async () => {
    await openWorkflowCanvasMenu({ evaluate, poll, rpc }); await click('[role=menuitem]', '项目会话历史');
    await poll(() => evaluate('!!document.querySelector("dialog[open] .project-timeline")'));
  };
  await choose('Issue'); await click('.issue-title', '校对交接材料');
  await click('.item-links button', `${source.name} · completed`);
  await poll(() => evaluate(`document.activeElement?.dataset.entryId==='request'`));
  await click(`.react-flow__node[data-id="${target.id}"] h3`);
  await fill('#task-instruction', '仍在编辑的补充内容');
  await openHistory();
  const initialLayout = await evaluate(`(() => {
    const dialog=document.querySelector('dialog[open]'), timeline=dialog.querySelector('.project-timeline');
    const identity=timeline.querySelector('.timeline-identity'), rows=[...timeline.querySelectorAll('.chat-entry')];
    const origins=rows.map(row=>row.querySelector('.chat-bubble').getBoundingClientRect().x);
    const body=getComputedStyle(timeline.querySelector('.sent-message-body .project-markdown p'));
    return {fits:timeline.getBoundingClientRect().width<=720,identity:identity?.getBoundingClientRect().width??0,aligned:Math.max(...origins)-Math.min(...origins)<1,enter:getComputedStyle(dialog).animationDuration,body:body.fontSize+'/'+body.lineHeight};
  })()`);
  assert.deepEqual(initialLayout, { fits: true, identity: 24, aligned: true, enter: '0.16s', body: '14px/22px' });
  assert(await evaluate(`document.querySelector('dialog[open] [data-entry-id="archived-reply"]').innerText.includes('已移除') && !document.querySelector('dialog[open] [data-entry-id="archived-reply"] .timeline-actions')`));
  assert(await evaluate(`(() => {const e=document.querySelector('dialog[open] [data-entry-id="tool"] .native-tool-title');return e.scrollHeight>e.clientHeight;})()`));
  await evaluate(`document.documentElement.dataset.theme='dark'`);
  await poll(() => evaluate(`document.querySelector('dialog[open]').getAnimations().every(animation=>animation.playState!=='running')`));
  await screenshot('history-timeline.png');
  await key('Escape', 27);
  await poll(() => evaluate(`!document.querySelector('dialog[open]') && !!document.activeElement?.closest('.flow-wrap')`));
  await openHistory();
  await rpc('Emulation.setDeviceMetricsOverride', { width: 900, height: 680, deviceScaleFactor: 1.25, mobile: false });
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  assert(await evaluate(`(() => {const d=document.querySelector('dialog[open]'), r=d.getBoundingClientRect();return getComputedStyle(d).animationName==='none' && r.left>=0 && r.right<=innerWidth;})()`));

  assert(await evaluate(`!!document.querySelector('dialog[open] [data-entry-id="receive-second"] [data-reply-to="original-first"]')`));
  await evaluate(`document.querySelector('dialog[open] [data-entry-id="receive-second"] [data-reply-to="original-second"]').focus()`);
  await key('Enter', 13);
  await poll(() => evaluate(`!document.querySelector('dialog[open]') && document.activeElement?.dataset.entryId==='original-second'`));
  await openHistory();
  await click('dialog[open] [data-entry-id="receive-only"] button', '定位原消息');
  await poll(() => evaluate(`[...document.querySelectorAll('dialog[open] [role=status]')].some(status => status.textContent.includes('已定位保留的接收记录')) && document.activeElement?.dataset.entryId==='receive-only'`));
  assert.equal(await evaluate(`getComputedStyle(document.activeElement).animationName`), 'none');
  await click('dialog[open] [data-entry-id="receive-only"] button', '回到节点会话');
  await poll(() => evaluate(`!document.querySelector('dialog[open]') && document.activeElement?.id==='task-instruction' && ${editorText('#task-instruction')}==='仍在编辑的补充内容'`));
  await openHistory();
  await click('dialog[open] [data-entry-id="original-second"] button', '打开工作项');
  await poll(() => evaluate(`!document.querySelector('dialog[open]') && document.querySelector('[aria-label="工作项标题"]')?.value==='核对第二份材料'`));

  await rpc('Emulation.clearDeviceMetricsOverride');
  await choose('文档'); await click('.document-file', '校对笔记');
  const treeArrow = '.document-tree-chevron svg';
  const arrowStyle = () => evaluate(`(() => { const arrow=document.querySelector(${JSON.stringify(treeArrow)});return [arrow.getAttribute('width'), getComputedStyle(arrow).transitionDuration]; })()`);
  assert.deepEqual(await arrowStyle(), ['16', '0s']);
  await rpc('Emulation.setEmulatedMedia', { features: [] });
  assert.deepEqual(await arrowStyle(), ['16', '0.12s']);
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  const reference = '.document-sidebar .item-links .link-action';
  await poll(() => evaluate(`document.querySelector(${JSON.stringify(reference)})?.textContent.includes(${JSON.stringify(itemNumber(targetDocument))})`));
  await evaluate(`document.querySelector('.document-sidebar nav button').focus()`); await key('Enter', 13);
  assert(await evaluate(`document.activeElement?.tagName==='H1' && document.activeElement?.textContent==='交接提纲'`));
  assert(await evaluate(`(() => {const e=document.querySelector(${JSON.stringify(reference)});return e.getBoundingClientRect().height>=32 && getComputedStyle(e).transitionDuration==='0s';})()`));
  await screenshot('document-reference-actions.png');
  await evaluate(`document.querySelector(${JSON.stringify(reference)}).focus()`);
  assert(await evaluate(`document.activeElement?.matches(${JSON.stringify(reference)})`));
  await key('Enter', 13);
  const selectedDocument = `[data-document-path="${targetDocument.path}"] [aria-current=page]`;
  await poll(() => evaluate(`!!document.querySelector(${JSON.stringify(selectedDocument)}) && document.querySelector('.document-reading')?.innerText.includes('第二份说明')`));
  assert.deepEqual(await evaluate("(() => { const arrow=document.querySelector('.item-path > svg');return [arrow.getAttribute('width'),arrow.getAttribute('stroke-width'),getComputedStyle(arrow).transitionDuration]; })()"), ['12', '1.5', '0s']);
  await click('.document-file', '校对笔记');
  const missingLinks = ['.document-reading .item-reference', reference];
  const linkLabel = '缺失资料';
  const focusLink = (selector, label = linkLabel) => poll(() => evaluate(`(() => {
    const link = [...document.querySelectorAll(${JSON.stringify(selector)})].find(item => item.textContent.includes(${JSON.stringify(label)}));
    if (!link) return false;
    link.focus({ preventScroll: true });
    return document.activeElement === link;
  })()`));
  const focusedFeedback = () => poll(() => evaluate("document.getElementById(document.activeElement.getAttribute('aria-describedby'))?.textContent"));
  const readingPosition = () => evaluate(`({y: document.activeElement.getBoundingClientRect().top,
    scroll: document.querySelector('.management-detail').scrollTop})`);
  for (const selector of missingLinks) {
    await focusLink(selector);
    const before = await readingPosition();
    await key('Enter', 13);
    assert.match(await focusedFeedback(), /缺失资料/);
    assert(await evaluate(`document.activeElement.matches(${JSON.stringify(selector)}) && document.activeElement.textContent.includes(${JSON.stringify(linkLabel)})`));
    assert.deepEqual(await readingPosition(), before);
    assert.equal(await evaluate("document.querySelector('.document-reading h1')?.textContent"), '校对笔记');
    assert.equal(await evaluate("document.querySelector('.document-file.is-selected')?.dataset.documentPath"), 'docs/校对笔记.md');
  }
  await screenshot('037-document-reference-keeps-source.png');

  const composerIsBusy = () => evaluate("document.querySelector('.session-send')?.disabled");
  await poll(async () => await composerIsBusy() === false);
  const pending = app.hold(command => command.type === 'get_project_item' && command.itemId === targetDocument.id);
  await focusLink(missingLinks[0], itemNumber(targetDocument));
  await key('Enter', 13);
  assert.equal((await pending.arrived).projectItem.item.id, targetDocument.id);
  const firstDocument = '.document-file[data-document-path="docs/first/校对说明.md"]';
  await click(firstDocument);
  await poll(() => evaluate(`document.querySelector('.document-reading')?.textContent.includes('第一份说明')`));
  assert.equal(await composerIsBusy(), true);
  pending.release();
  await poll(async () => await composerIsBusy() === false);
  assert(await evaluate(`!!document.querySelector(${JSON.stringify(firstDocument + '.is-selected')}) && !document.querySelector('.project-management .reference-failure')`));

  await click('.document-file', '校对笔记');
  const tabbedRead = app.hold(command => command.type === 'get_project_item' && command.itemId === targetDocument.id);
  await focusLink(missingLinks[0], itemNumber(targetDocument));
  await key('Enter', 13);
  assert.equal((await tabbedRead.arrived).projectItem.item.id, targetDocument.id);
  await key('Tab', 9);
  assert(await evaluate(`!document.activeElement.textContent.includes(${JSON.stringify(itemNumber(targetDocument) + ' 校对说明')})`));
  tabbedRead.release();
  await poll(() => evaluate(`!!document.querySelector(${JSON.stringify(selectedDocument)}) && document.querySelector('.document-reading')?.textContent.includes('第二份说明')`));

  const path = join(project.root, targetDocument.path);
  renameSync(path, `${path}.moved`);
  await click('.document-file', '校对笔记');
  await focusLink(missingLinks[0], itemNumber(targetDocument));
  await key('Enter', 13);
  assert.match(await focusedFeedback(), /文档|文件/);
  assert.match(await focusedFeedback(), /校对说明/);
  assert.equal(await evaluate("document.querySelector('.document-file.is-selected')?.dataset.documentPath"), 'docs/校对笔记.md');
});
