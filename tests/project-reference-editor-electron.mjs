import assert from 'node:assert/strict';
import test from 'node:test';
import { itemLink } from '../src/shared/project-items.ts';
import { openFeedFixture } from './feed-electron-fixture.mjs';
import { editorText } from './human-review-electron-fixture.mjs';

test('inline project references keep their identity through editing, copying and sending', async t => {
  let fixture;
  const sent = [];
  const app = await openFeedFixture(t, {
    onCommand(command) { if (command.type === 'send_message') sent.push(command); },
    async prepare(engine) {
      const { project, nodes } = (await engine.command({ type: 'create_demo' })).snapshot.selected;
      const create = async input => (await engine.command({ type: 'update_project_item', projectId: project.id,
        input: { operation: 'create', request_id: crypto.randomUUID(), ...input } })).projectItem.item;
      const first = await create({ kind: 'document', title: '验收资料', path: 'docs/first/验收资料.md', body: '# 第一份资料' });
      const second = await create({ kind: 'document', title: '验收资料', path: 'docs/second/验收资料.md', body: '# 第二份资料' });
      const editor = await create({ kind: 'document', title: '交接记录', path: 'docs/交接记录.md', body: '# 交接记录' });
      const issue = await create({ kind: 'issue', title: '核对材料路径' });
      fixture = { project, nodes, first, second, editor, issue };
    },
  });
  const { click, evaluate, fill, poll, rpc, screenshot, engine } = app;
  const { project, nodes, first, second, editor, issue } = fixture;
  const key = async (key, code, modifiers = 0) => {
    for (const type of ['keyDown', 'keyUp']) await rpc('Input.dispatchKeyEvent', { type, key, code: key,
      windowsVirtualKeyCode: code, modifiers, ...(type === 'keyDown' && key === 'Enter' && !modifiers ? { text: '\r' } : {}) });
  };
  const text = value => rpc('Input.insertText', { text: value });
  const chips = selector => evaluate(`Array.from(document.querySelectorAll(${JSON.stringify(`${selector} .project-reference-token`)}), element => element.dataset.referenceId)`);
  const options = '.reference-results[role=listbox] [role=option]';
  const search = () => poll(() => evaluate(`document.querySelectorAll(${JSON.stringify(options)}).length === 2`));
  const contents = async item => (await engine.command({ type: 'get_project_item', projectId: project.id, itemId: item.id })).projectItem.item;
  const copy = () => evaluate(`(() => {
    const transfer = new DataTransfer();
    document.activeElement.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData: transfer }));
    return transfer.getData('text/plain');
  })()`);
  await click('.icon-rail button', '项目');
  await click('#sidebar-project-list button', project.name);
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await rpc('Emulation.setDeviceMetricsOverride', { width: 1100, height: 720, deviceScaleFactor: 1.25, mobile: false });
  await click(`.react-flow__node[data-id="${nodes[0].id}"] h3`);
  await evaluate("document.querySelector('.drawer-resizer').focus()");
  for (let count = 0; count < 5; count++) await key('ArrowRight', 39);
  await poll(() => evaluate("document.querySelector('#node-details-drawer').getBoundingClientRect().width === 320"));
  await fill('#task-instruction', '```\n[样例]\n```\n\n[样例]: mixcat://' + project.id + '/document/' + first.id);
  await key('Home', 36, 2);
  await key('ArrowDown', 40);
  await key('End', 35, 8);
  assert.equal(await copy(), '[样例]');
  await fill('#task-instruction', `[跨行\n引用](mixcat://${project.id}/document/${first.id})`);
  await poll(() => evaluate("document.querySelector('#task-instruction .project-reference-token')?.textContent === '跨行 引用'"));
  await fill('#task-instruction', `[旧引用][source]\n\n[source]: <mixcat://${project.id}/document/${first.id}>`);
  await poll(async () => (await chips('#task-instruction'))[0] === first.id);
  await key('Home', 36, 2);
  await key('ArrowRight', 39, 8);
  assert.equal(await copy(), `[旧引用](mixcat://${project.id}/document/${first.id})`);
  await fill('#task-instruction', '核对 @验收资料');
  await search();
  assert.deepEqual(new Set(await evaluate(`Array.from(document.querySelectorAll(${JSON.stringify(options)}), option => option.querySelector('.reference-path')?.textContent)`)), new Set([first.path, second.path]));
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.reference-results:popover-open')).animationDuration"), '0.14s');
  await screenshot('reference-candidates.png');
  await click(options, first.path);
  await poll(async () => (await chips('#task-instruction'))[0] === first.id);
  await text('@验收资料');
  await search();
  const selected = await evaluate(`Array.from(document.querySelectorAll(${JSON.stringify(options)})).findIndex(option => option.textContent.includes(${JSON.stringify(second.path)}))`);
  assert(selected >= 0);
  if (selected === 1) await key('ArrowDown', 40);
  await poll(() => evaluate(`document.querySelector('.reference-results [aria-selected=true]')?.textContent.includes(${JSON.stringify(second.path)})`));
  await key('Enter', 13);
  await poll(async () => (await chips('#task-instruction')).length === 2);
  assert.deepEqual(await chips('#task-instruction'), [first.id, second.id]);
  await screenshot('reference-tokens-narrow.png');
  await key('Backspace', 8);
  assert.deepEqual(await chips('#task-instruction'), [first.id]);
  await key('a', 65, 2);
  assert.equal(await evaluate("getComputedStyle(document.querySelector('#task-instruction .project-reference-token[data-selected]')).outlineWidth"), '2px');
  assert.equal((await copy()).trim(), `核对 ${itemLink(project.id, first)}`);

  await click(`.react-flow__node[data-id="${nodes[1].id}"] h3`);
  await poll(() => evaluate(`document.querySelector('.session-node-title h2')?.textContent === ${JSON.stringify(nodes[1].name)}`));
  assert.deepEqual(await chips('#task-instruction'), []);
  await click(`.react-flow__node[data-id="${nodes[0].id}"] h3`);
  await poll(async () => (await chips('#task-instruction'))[0] === first.id);
  await click('.node-composer button', '发送');
  await poll(() => sent.length === 1);
  assert.deepEqual(sent[0].work_context.references.map(reference => reference.id), [first.id]);
  assert.equal(sent[0].input[0].text.trim(), `核对 ${itemLink(project.id, first)}`);
  await poll(async () => (await chips('#task-instruction')).length === 0);
  await click('#task-instruction');
  await key('z', 90, 2);
  assert.deepEqual(await chips('#task-instruction'), []);

  await click('.project-view-nav button', 'Issue');
  await click('.issue-title', issue.title);
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await fill('.management-detail [aria-label="工作项正文"]', '@验收资料');
  await search();
  await click(options, first.path);
  await poll(async () => (await chips('.management-detail [aria-label="工作项正文"]'))[0] === first.id);
  await click('.item-save-actions .primary', '保存');
  await poll(async () => (await contents(issue)).body.includes(itemLink(project.id, first)));
  await fill('[aria-label="Issue 评论"]', '@验收资料');
  await poll(() => evaluate(`Array.from(document.querySelectorAll(${JSON.stringify(options)})).some(option => option.textContent.includes(${JSON.stringify(second.path)}))`));
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.reference-results:popover-open')).animationName"), 'none');
  await click(options, second.path);
  await poll(async () => (await chips('[aria-label="Issue 评论"]'))[0] === second.id);
  await click('.item-comments button', '发表评论');
  await poll(async () => (await contents(issue)).comments[0]?.body.includes(itemLink(project.id, second)));

  await click('.project-view-nav button', '文档');
  await click('.document-file', editor.title);
  await click('.item-detail-heading button', '编辑');
  await fill('[aria-label="工作项正文"][contenteditable=true]', '- 核对 @验收资料');
  const optionIndex = await poll(() => evaluate(`(() => {
    const index = Array.from(document.querySelectorAll('.cm-tooltip-autocomplete li')).findIndex(option => option.textContent.includes(${JSON.stringify(second.path)}) && !!option.querySelector('svg'));
    return index < 0 ? null : { index };
  })()`));
  await evaluate("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter',code:'Enter',isComposing:true,bubbles:true,cancelable:true}))");
  assert.deepEqual(await chips('[aria-label="工作项正文"]'), []);
  assert(await evaluate("document.activeElement.textContent.includes('@验收资料') && !!document.querySelector('.cm-tooltip-autocomplete li')"));
  for (let index = 0; index < optionIndex.index; index++) await key('ArrowDown', 40);
  await key('Enter', 13);
  await poll(async () => (await chips('[aria-label="工作项正文"]'))[0] === second.id);
  await poll(async () => (await contents(editor)).body.includes(itemLink(project.id, second)));
  await click('.document-editing [aria-label="工作项标题"]');
  await poll(() => evaluate(`!!document.querySelector('.document-editing .project-reference-token[data-reference-id="${second.id}"] svg[width="16"]')`));

  await click('.project-view-nav button', 'Issue');
  await click('.issue-title', issue.title);
  const issueBody = '.management-detail [aria-label="工作项正文"]';
  await fill(issueBody, '父 Issue 编辑内容');
  await click('.item-save-actions .primary', '保存');
  await poll(async () => (await contents(issue)).body === '父 Issue 编辑内容');
  await click('.item-detail-actions button', '子 Issue');
  await poll(() => evaluate("document.querySelector('.item-detail-state')?.textContent === '新建子 Issue'"));
  await click(issueBody);
  await key('z', 90, 2);
  assert.equal(await evaluate(editorText(issueBody)), '');
  assert.deepEqual(await chips(issueBody), []);
});
