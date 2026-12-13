import assert from 'node:assert/strict';
import test from 'node:test';
import { openBoarduiReviewFixture } from './boardui-review-electron-fixture.mjs';

test('121 and 128 render as distinct workspaces in the isolated review client', async t => {
  const { evaluate, rpc, poll, click, fill, screenshot } = await openBoarduiReviewFixture(t, 'conversation-templates');
  const host = '.review-conversation-template';
  const editor = '.conversation-template-composer textarea';
  const recipient = '.conversation-template-composer [aria-label="当前接收方"]';
  const messageArea = '.conversation-template-scroll';
  const records = '.conversation-template-messages';
  const side = '.conversation-template-side';
  const archive = '.conversation-template-nodes button[data-node-id="node-review"]';
  const editing = '.conversation-template-nodes button[data-node-id="node-editor"]';
  const checking = '.conversation-template-nodes button[data-node-id="node-facts"]';
  const work = '.conversation-template-header-actions button:last-child';
  const text = selector => evaluate(`document.querySelector(${JSON.stringify(selector)})?.innerText ?? ''`);
  const focus = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);
  const hasFocus = selector => poll(() => evaluate(`document.activeElement.matches(${JSON.stringify(selector)})`));
  const value = () => evaluate(`document.querySelector('${editor}').value`);
  const scroll = () => evaluate(`document.querySelector('${messageArea}').scrollTop`);
  const modal = () => evaluate(`document.querySelector('${side}').matches(':modal')`);
  const resize = (width, height = 900, scale = 1) =>
    rpc('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: false });
  const dimensions = selectors => evaluate(`JSON.stringify(${JSON.stringify(selectors)}.map(selector =>
    Math.round(document.querySelector(selector).getBoundingClientRect().width)))`).then(JSON.parse);
  const renderState = () => evaluate(`({
    resources: performance.getEntriesByType('resource').map(entry => entry.name),
    local: Object.entries(localStorage), session: Object.entries(sessionStorage)
  })`);
  const settled = () => evaluate('Promise.all(document.getAnimations().map(animation => animation.finished.catch(() => {})))');

  async function key(key, windowsVirtualKeyCode, modifiers = 0) {
    for (const type of ['keyDown', 'keyUp']) await rpc('Input.dispatchKeyEvent', {
      type, key, code: key, windowsVirtualKeyCode, modifiers,
      ...(type === 'keyDown' && key === 'Enter' && !modifiers ? { text: '\r' } : {}),
    });
  }

  async function openCase(href, title) {
    await evaluate(`location.hash = ${JSON.stringify(href)}`);
    await poll(() => evaluate(`document.querySelector('.review-entry-id')?.textContent.startsWith(${JSON.stringify(href.slice(2, 5))})`));
    await hasFocus('main h1');
    assert.equal(await text('main h1'), title);
    assert.equal(await evaluate(`document.querySelectorAll('${host}').length`), 1);
  }

  async function theme(value) {
    await evaluate(`(() => {
      const picker = document.querySelector('.review-toolbar select[aria-label="主题"]');
      picker.value = '${value}';
      picker.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await poll(() => evaluate(`document.documentElement.dataset.theme === '${value}'`));
  }

  await rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await resize(1460);
  await poll(() => evaluate('location.hash.startsWith("#/")'));

  await t.test('121 locates handoffs and retains unsent input, recipient and scroll per node', async () => {
    await openCase('#/121/template-multi-agent-chat', '多节点工作区');
    const isolation = await renderState();
    assert.deepEqual(await dimensions([host, '.conversation-template-nodes', side]), [1100, 208, 288]);
    assert.equal(await modal(), false);
    assert.match(await text(side), /HANDOFF-03.*发布复核.*已归档.*MSG-110/s);
    await screenshot('review-121-multi-node-wide.png');

    await fill(editor, '策划编辑输入：整理复核截图。');
    await evaluate(`document.querySelector('${messageArea}').scrollTop = 134`);
    const editorPosition = await scroll();
    assert(editorPosition > 0);
    await focus(editing);
    await key('ArrowDown', 40);
    await hasFocus(checking);
    assert.equal(await evaluate(`document.querySelector('${editing}').ariaCurrent`), 'true');
    await key('Enter', 13);
    assert.match(await text(recipient), /事实核查/);
    assert.equal(await value(), '');
    assert.equal(await evaluate(`getComputedStyle(document.querySelector('${records}')).animationDuration`), '0.14s');
    await fill(editor, '事实核查输入：补充对应出处。');
    await evaluate(`document.querySelector('${messageArea}').scrollTop = 73`);
    const factsPosition = await scroll();
    assert(factsPosition > 0);

    await focus(checking);
    await key('ArrowUp', 38);
    await hasFocus(editing);
    await key('Enter', 13);
    assert.match(await text(recipient), /策划编辑/);
    assert.equal(await value(), '策划编辑输入：整理复核截图。');
    assert.equal(await scroll(), editorPosition);
    await click(work);
    await click(`${side} button`, '定位源消息');
    await hasFocus('[data-message-id="MSG-110"]');
    assert.match(await text('[data-message-id="MSG-110"]'), /发布复核.*MSG-110.*发布核对已通过/s);
    assert.equal(await evaluate(`document.querySelector('${archive}').ariaCurrent`), 'true');
    assert.match(await text('.conversation-template-archived'), /已归档/);
    await click('.conversation-template-locate button', '返回会话');
    await hasFocus(work);
    assert.match(await text(recipient), /策划编辑/);
    assert.equal(await scroll(), editorPosition);
    assert.equal(await value(), '策划编辑输入：整理复核截图。');

    await click('.conversation-template-header-actions button', '项目会话历史');
    await click(`${side} button`, '已核对的发布清单');
    await hasFocus('[data-message-id="MSG-108"]');
    assert.match(await text('[data-message-id="MSG-108"]'), /事实核查.*MSG-108.*发布核对表/s);
    await click('.conversation-template-locate button', '返回会话');
    await click(checking);
    assert.equal(await scroll(), factsPosition);
    assert.equal(await value(), '事实核查输入：补充对应出处。');
    assert.deepEqual(await renderState(), isolation);

    await click(work);
    await hasFocus(`${side} h2`);
    await click(`${side} .conversation-template-side-heading button`, '返回会话');
    await hasFocus(editor);
    await resize(1060);
    await poll(() => evaluate(`document.querySelector('${host}').dataset.compact === 'true'`));
    assert.equal(await modal(), false);
    await hasFocus(editor);
    await theme('light');
    const beforeDrawer = await scroll();
    await click(work);
    await poll(modal);
    await hasFocus(`${side} h2`);
    assert.match(await evaluate(`getComputedStyle(document.querySelector('${side}')).transitionDuration`), /0\.17s/);
    await settled();
    await screenshot('review-121-handoff-narrow.png');
    await key('Escape', 27);
    await hasFocus(work);
    assert.equal(await modal(), false);
    assert.equal(await scroll(), beforeDrawer);
    assert.equal(await value(), '事实核查输入：补充对应出处。');

    await resize(390, 900, 1.25);
    await click('.review-motion-control input');
    await click(work);
    await poll(modal);
    assert.equal(await evaluate(`getComputedStyle(document.querySelector('${side}')).transitionDuration`), '0s');
    await key('Escape', 27);
    await hasFocus(work);
    assert.equal(await evaluate(`document.querySelector('${host}').getBoundingClientRect().right <= innerWidth`), true);
    assert.equal(await evaluate('document.querySelector(".conversation-template-composer").getBoundingClientRect().bottom <= innerHeight'), true);
    await screenshot('review-121-multi-node-390.png');
    await click('.review-motion-control input');
  });

  await t.test('128 isolates its editor while switching resources and returning from a narrow overlay', async () => {
    await resize(1460);
    await theme('violet');
    await openCase('#/128/template-ai-chat', '会话与工作面板并排');
    const isolation = await renderState();
    assert.deepEqual(await dimensions([host, '.conversation-template-nodes', side]), [1100, 200, 356]);
    const longText = Array.from({ length: 92 }, (_, index) => `第 ${index + 1} 行发布核对内容。`).join('\n');
    const messageCount = () => evaluate(`document.querySelectorAll('${records} article').length`);
    const initialCount = await messageCount();
    await fill(editor, longText);
    assert.equal(await value(), longText);
    assert.equal(await evaluate(`document.querySelector('${editor}').scrollHeight > document.querySelector('${editor}').clientHeight * 3`), true);
    const widthBefore = (await dimensions([editor]))[0];
    await click(`${side} button`, '发布核对表');
    await focus(`${side} [role="tab"][data-tab="resources"]`);
    await key('ArrowRight', 39);
    await hasFocus(`${side} [role="tab"][data-tab="preview"]`);
    assert.match(await text(`${side} [role="tabpanel"]:not([hidden])`), /发布核对表.*DOC-022.*MSG-108/s);
    await focus(`${side} pre`);
    await key('Enter', 13, 2);
    assert.equal(await messageCount(), initialCount);
    assert.equal(await value(), longText);
    assert.equal((await dimensions([editor]))[0], widthBefore);
    await screenshot('review-128-resource-preview-wide.png');

    await click(work);
    await hasFocus(`${side} h2`);
    await click(`${side} .conversation-template-side-heading button`, '返回会话');
    await hasFocus(editor);
    await resize(1024);
    await poll(() => evaluate(`document.querySelector('${host}').dataset.compact === 'true'`));
    assert.equal(await modal(), false);
    await hasFocus(editor);
    const widthBeforeOverlay = (await dimensions([editor]))[0];
    await click(work);
    await poll(modal);
    assert.match(await text(`${side} [role="tabpanel"]:not([hidden])`), /DOC-022/);
    await click(`${side} [role="tab"]`, '资源');
    await click(`${side} button`, '截图索引');
    await click(`${side} [role="tab"]`, '预览');
    assert.match(await text(`${side} [role="tabpanel"]:not([hidden])`), /DOC-023/);
    await settled();
    await screenshot('review-128-resources-overlay.png');
    await key('Escape', 27);
    await hasFocus(work);
    assert.equal(await modal(), false);
    assert.equal((await dimensions([editor]))[0], widthBeforeOverlay);
    assert.match(await text(recipient), /策划编辑/);
    assert.equal(await value(), longText);

    await focus(editor);
    await evaluate(`(() => {
      const input = document.querySelector('${editor}');
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter', ctrlKey: true, isComposing: true }));
      input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    })()`);
    assert.equal(await messageCount(), initialCount);
    assert.equal(await value(), longText);
    await click('.conversation-template-composer button', '发送');
    await poll(async () => (await messageCount()) === initialCount + 1);
    assert.equal(await value(), '');
    assert.match(await text('[data-message-id="LOCAL-01"]'), /第 92 行发布核对内容/);
    assert.deepEqual(await renderState(), isolation);
  });

  await t.test('128 edits resource text with native IME and keeps conversation send separate', async () => {
    await resize(1460);
    await openCase('#/121/template-multi-agent-chat', '多节点工作区');
    await openCase('#/128/template-ai-chat', '会话与工作面板并排');
    const isolation = await renderState();
    const chatText = '会话内容：将核对结果交给策划编辑。';
    const field = `${side} textarea`;
    const fieldValue = () => evaluate(`document.querySelector('${field}').value`);
    const messageCount = () => evaluate(`document.querySelectorAll('${records} article').length`);
    const initialCount = await messageCount();
    await fill(editor, chatText);
    await click(`${side} button`, '发布核对表');
    assert.equal(await evaluate(`document.querySelectorAll('${field}').length`), 1);
    assert.match(await fieldValue(), /发布核对表.*MSG-108/s);
    const edited = '补充：核对窄窗的键盘入口。';
    await fill(field, edited);
    await hasFocus(field);
    await rpc('Input.imeSetComposition', { text: 'zhongwen', selectionStart: 8, selectionEnd: 8 });
    assert.equal(await messageCount(), initialCount);
    assert.equal(await value(), chatText);
    await rpc('Input.imeSetComposition', { text: '中文核对', selectionStart: 4, selectionEnd: 4 });
    await rpc('Input.insertText', { text: '中文核对' });
    assert.equal(await fieldValue(), edited + '中文核对');
    await key('Enter', 13, 2);
    const updatedResource = await fieldValue();
    assert.equal(await messageCount(), initialCount);
    assert.equal(await value(), chatText);
    await screenshot('review-128-resource-editor.png');
    await click(`${side} [role="tab"]`, '预览');
    assert.equal(await evaluate(`document.querySelector('${side} pre').textContent`), updatedResource);
    assert.match(await text(`${side} [role="tabpanel"]:not([hidden])`), /DOC-022.*样例内已修改/s);
    await screenshot('review-128-edited-preview.png');
    await click(`${side} [role="tab"]`, '资源');
    await click(`${side} button`, '截图索引');
    assert.match(await fieldValue(), /截图索引.*已核对的原生回执/s);
    await click(`${side} button`, '发布核对表');
    assert.equal(await fieldValue(), updatedResource);
    assert.deepEqual(await renderState(), isolation);
  });
});
