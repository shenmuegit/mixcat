import assert from 'node:assert/strict';
import test from 'node:test';
import { accountFixture } from './account-fixture.ts';
import { openFeedFixture } from './feed-electron-fixture.mjs';
import { projectDirectory } from '../src/core/paths.ts';

const question = '确认交接材料的验收范围';
const error = '本次回答暂未提交，请重试。';
const answer = '核对第一版内容\n保留已确认的交付范围。';
const card = '.session-detail .native-request[data-question=true]';
const field = card + ' textarea';
const submit = card + ' button[type=submit]';

test('041 and 069 keep editable native answers and document retry independent', async t => {
  const account = accountFixture(), nativeReplies = [], commands = [];
  let project, node, doc, activeOptions, turnArgs, failed = false;
  const app = await openFeedFixture(t, {
    accountFactory: account.factory,
    subscribeApp: true,
    nativeFactory(options) {
      return { async connect() {}, async close() {}, async rpc(method, args) {
        if (method === 'account/read') return { account: { type: 'chatgpt', email: 'test@example.invalid' } };
        if (method === 'model/list') return { data: [{ model: 'fixture-model', displayName: '受控模型', isDefault: true }], nextCursor: null };
        if (method === 'thread/start') return { thread: { id: 'local-thread' }, model: 'fixture-model', sandbox: { type: 'workspaceWrite' }, approvalPolicy: 'on-request' };
        if (method === 'turn/start') { activeOptions = options; turnArgs = args; return { turn: { id: 'local-turn' } }; }
        if (method === 'thread/items/list') return { data: [], nextCursor: null };
        if (method === 'plugin/installed') return { marketplaces: [], marketplaceLoadErrors: [] };
        if (method === 'skills/list') return { data: [], nextCursor: null };
        return {};
      }, respond(id, result) {
        if (!failed) { failed = true; throw new Error(error); }
        nativeReplies.push({ id, result });
      } };
    },
    onCommand(command) { if (command?.type === 'respond_native') commands.push(command); },
    async prepare(engine, fixture) {
      const { snapshot } = await engine.command({ type: 'create_project', name: '交接反馈验收', root: projectDirectory(fixture, 'project') });
      project = snapshot.selected.project;
      node = snapshot.selected.nodes[0];
      await engine.command({ type: 'save_node', projectId: project.id, node: { ...node, model: 'fixture-model' } });
      doc = (await engine.command({ type: 'update_project_item', projectId: project.id, input: {
        operation: 'create', kind: 'document', title: '交接验收记录', body: '这一版已保存。', request_id: crypto.randomUUID(),
      } })).projectItem.item;
    },
  });
  const { click, evaluate, poll, pressKey, rpc, screenshot } = app;
  await click('.icon-rail button[aria-label="项目"]');
  await click('.sidebar-project-list button,.project-card', project.name);
  await rpc('Emulation.setDeviceMetricsOverride', { width: 880, height: 576, deviceScaleFactor: 1.25, mobile: false });
  await rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
  await evaluate("document.documentElement.dataset.theme = 'dark'");
  await app.engine.command({ type: 'send_message', projectId: project.id, nodeId: node.id, mode: 'codex',
    input: [{ type: 'text', text: '请求验收意见。', text_elements: [] }],
  });
  await poll(() => !!activeOptions);
  const get = async () => (await app.engine.command({ type: 'snapshot', projectId: project.id })).snapshot.selected;
  await click('.project-view-nav button', '文档');
  await click(`[data-document-key="file:${doc.id}"]`);
  await click('.item-detail-heading button', '编辑');
  const rejectSave = command => command?.type === 'update_project_item' && command.input.operation === 'edit' && command.input.id === doc.id;
  app.rejectNext(rejectSave, '文档仍被占用，可以重试保存。');
  await evaluate("document.querySelector('.document-editing .cm-content').focus()");
  await pressKey('End', 'End', 35, 2);
  await rpc('Input.insertText', { text: '\n\n重试应写入这一行。' });
  activeOptions.onRequest({ id: 'question-request', method: 'item/tool/requestUserInput', params: {
    threadId: turnArgs.threadId, turnId: 'local-turn', questions: [{ id: 'notes', question, options: null, isSecret: false }],
  } });
  await poll(() => evaluate("document.querySelector('.document-save-notice [role=alert]')?.textContent.includes('文档仍被占用')"));
  const pending = (await get()).requests[0];
  assert.equal(pending?.nodeId, node.id);
  assert.equal(commands.length, 0);
  await screenshot('069-document-error-with-pending-question.png');
  await click('.document-save-notice button', '重试保存');
  await poll(() => evaluate("!document.querySelector('.document-save-notice')"));
  const stored = (await app.engine.command({ type: 'get_project_item', projectId: project.id, itemId: doc.id })).projectItem.item.body;
  assert.match(stored, /重试应写入这一行/);
  assert.equal((await get()).requests[0]?.key, pending.key);
  await click('.project-view-nav button', '工作流');
  await click(`.react-flow__node[data-id="${node.id}"] h3`);
  await poll(() => evaluate(`document.querySelector(${JSON.stringify(card)})?.textContent.includes(${JSON.stringify(question)})`));
  await screenshot('069-question-still-pending.png');
  t.diagnostic('069 document retry persisted the text and preserved the original pending native request');

  await click(field);
  await evaluate(`(() => {
    const box = document.querySelector(${JSON.stringify(field)});
    window.answerKeyEvents = [];
    box.addEventListener('keydown', event => { window.answerKeyEvents.push({ key: event.key, composing: event.isComposing }); });
  })()`);
  await rpc('Input.imeSetComposition', { text: 'hedui', selectionStart: 5, selectionEnd: 5 });
  await poll(() => evaluate(`document.querySelector(${JSON.stringify(field)})?.value === 'hedui'`));
  await rpc('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await rpc('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  assert(await evaluate("window.answerKeyEvents.some(event => event.key === 'Enter' && event.composing)"));
  assert.equal(commands.length, 0);
  await rpc('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 });
  await app.fill(field, '');
  const [firstLine, nextLine] = answer.split('\n');
  await rpc('Input.imeSetComposition', { text: firstLine, selectionStart: firstLine.length, selectionEnd: firstLine.length });
  await rpc('Input.insertText', { text: firstLine });
  await poll(() => evaluate(`document.querySelector(${JSON.stringify(field)})?.value === ${JSON.stringify(firstLine)}`));
  await pressKey('Enter', 'Enter', 13);
  await rpc('Input.insertText', { text: nextLine });
  await poll(() => evaluate(`document.querySelector(${JSON.stringify(field)})?.value === ${JSON.stringify(answer)}`));
  await pressKey('Tab', 'Tab', 9);
  assert(await evaluate(`document.activeElement.matches(${JSON.stringify(submit)})`));
  assert.equal(commands.length, 0);
  await pressKey('Enter', 'Enter', 13);
  await poll(() => evaluate(`document.querySelector(${JSON.stringify(card + ' .question-response-error')})?.textContent.includes(${JSON.stringify(error)})`));
  await poll(() => evaluate(`document.activeElement.matches(${JSON.stringify(submit)}) && !document.activeElement.disabled`));
  assert.equal((await get()).requests[0]?.key, pending.key);
  assert.equal(commands.length, 1);
  assert.deepEqual(commands[0].result, { answers: { notes: { answers: [answer] } } });
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(field)}).value`), answer);
  const failedFeedback = await evaluate(`(() => {
    const box = document.querySelector(${JSON.stringify(field)}), button = document.querySelector(${JSON.stringify(submit)});
    const feedback = document.querySelector(${JSON.stringify(card + ' .question-response-error')});
    const cancel = button.form.querySelector('button[type=button].secondary');
    const actions = button.closest('.approval-actions');
    const viewport = feedback.closest('.session-scroll').getBoundingClientRect();
    const bounds = [feedback, button, cancel].map(element => element.getBoundingClientRect());
    return {
      reason: feedback.textContent,
      described: Boolean(feedback.id) && [box, button].every(element => element.getAttribute('aria-describedby')?.split(' ').includes(feedback.id)),
      fitsFooter: actions.contains(feedback) && actions.scrollWidth <= actions.clientWidth &&
        bounds[0].top <= bounds[1].top + 1,
      visible: bounds.every(rect => rect.top >= viewport.top - 1 && rect.bottom <= viewport.bottom + 1),
      grouped: Math.abs(bounds[1].top - bounds[2].top) < 1 && bounds[1].right < bounds[2].left,
    };
  })()`);
  await screenshot('041-native-answer-failed.png');
  await pressKey('Enter', 'Enter', 13);
  await poll(async () => !(await get()).requests?.length);
  assert.equal(commands.length, 2);
  assert.deepEqual(nativeReplies, [{ id: 'question-request', result: { answers: { notes: { answers: [answer] } } } }]);
  assert.deepEqual(failedFeedback, { reason: error, described: true, fitsFooter: true, visible: true, grouped: true },
    'The failed answer remains described with the reason and both actions visible in its own footer');
});

