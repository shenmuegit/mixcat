import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { openFeedFixture } from './feed-electron-fixture.mjs';

test('node message copies have a bounded, pausable and dismissible receipt', async t => {
  let project, nodes;
  const messages = [
    '第一条消息',
    '第二条消息',
    '第三条消息',
    '请核对更新后的[资料](mixcat://example/document/source)。\n保留换行。',
  ];
  const { click, evaluate, poll, rpc, screenshot } = await openFeedFixture(t, {
    async prepare(engine) {
      ({ project, nodes } = (await engine.command({ type: 'create_demo' })).snapshot.selected);
      for (const text of messages) {
        await engine.command({ type: 'send_message', projectId: project.id, nodeId: nodes[0].id,
          mode: 'demo', input: [{ type: 'text', text }] });
      }
      for (let attempt = 0; attempt < 100; attempt++) {
        const { tasks } = (await engine.command({ type: 'snapshot', projectId: project.id })).snapshot.selected;
        if (tasks.filter(task => task.nodeId === nodes[0].id && task.status === 'completed').length === messages.length) return;
        await delay(50);
      }
      assert.fail('The four fixture messages did not finish');
    },
  });
  await click('.icon-rail button', '项目');
  await click('#sidebar-project-list button', project.name);
  await rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
  await rpc('Emulation.setDeviceMetricsOverride', { width: 1100, height: 720, deviceScaleFactor: 1.25, mobile: false });
  await click(`.react-flow__node[data-id="${nodes[0].id}"] h3`);
  await evaluate("document.querySelector('.drawer-resizer').focus()");
  async function key(key, windowsVirtualKeyCode) {
    for (const type of ['keyDown', 'keyUp']) await rpc('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode,
      ...(type === 'keyDown' && key === 'Enter' ? { text: '\r' } : {}) });
  }
  for (let i = 0; i < 5; i++) await key('ArrowRight', 39);
  await poll(() => evaluate("document.querySelector('#node-details-drawer')?.getBoundingClientRect().width === 320"));
  await evaluate(`(() => {
    window.copies = [];
    Object.defineProperty(navigator.clipboard, 'writeText', { value: async text => {
      if (window.rejectCopy) throw Error('剪贴板暂不可写');
      window.copies.push(text);
    } });
  })()`);
  const copy = '.chat-input[data-user-message] button[aria-label="复制消息"]';
  const close = 'button[aria-label="关闭通知"]';
  const notice = '.message-copy-notice:not([data-leaving])';
  const count = () => evaluate(`document.querySelectorAll(${JSON.stringify(notice)}).length`);
  const copyAt = index => evaluate(`document.querySelectorAll(${JSON.stringify(copy)})[${index}].click()`);
  const copyFocus = () => evaluate(`document.querySelectorAll(${JSON.stringify(copy)})[3].focus()`);
  const closeFocus = () => evaluate(`document.querySelector(${JSON.stringify(close)}).focus()`);
  await poll(() => evaluate(`document.querySelectorAll(${JSON.stringify(copy)}).length === 4`));
  await copyFocus();
  await key('Enter', 13);
  await poll(async () => await count() === 1);
  await copyAt(3);
  await copyAt(3);
  assert.deepEqual(await evaluate('window.copies'), Array(3).fill(messages[3]));
  assert.equal(await count(), 1);
  await closeFocus();
  await delay(200);
  await screenshot('copy-feedback-narrow.png');
  assert(await evaluate(`(() => {
    const card = document.querySelector(${JSON.stringify(notice)}).getBoundingClientRect();
    const button = document.querySelector(${JSON.stringify(close)}).getBoundingClientRect();
    const composer = document.querySelector('.node-composer').getBoundingClientRect();
    const jump = document.querySelector('.session-jump-latest')?.getBoundingClientRect();
    return card.width <= 320 && composer.left - card.right >= 8 && (!jump || jump.left - card.right >= 8)
      && button.width >= 32 && button.height >= 32;
  })()`));
  await delay(5100);
  assert.equal(await count(), 1, 'keyboard focus pauses the timeout');
  await copyFocus();
  await poll(async () => await count() === 0);
  await key('Enter', 13);
  await poll(async () => await count() === 1);
  await closeFocus();
  await key('Enter', 13);
  await poll(async () => await count() === 0);
  assert(await evaluate(`document.activeElement === document.querySelectorAll(${JSON.stringify(copy)})[3]`));

  for (const index of [0, 1, 2, 3]) await copyAt(index);
  await poll(async () => await count() === 3);
  assert.deepEqual(await evaluate('window.copies.slice(-4)'), messages);
  await delay(180);
  await rpc('Animation.enable');
  await rpc('Animation.setPlaybackRate', { playbackRate: 0.25 });
  await copyAt(1);
  await poll(() => evaluate(`document.getAnimations().some(animation =>
    animation.id === 'copy-notice-reorder' && animation.effect.getTiming().duration === 140)`));
  await rpc('Animation.setPlaybackRate', { playbackRate: 1 });
  await delay(160);
  await click(close);
  await poll(async () => await count() === 2);
  await rpc('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 40, y: 60 });
  await poll(async () => await count() === 0);

  await copyAt(3);
  await delay(2800);
  const point = await evaluate(`(() => {
    const rect = document.querySelector(${JSON.stringify(notice)}).getBoundingClientRect();
    return { x: rect.left + 20, y: (rect.top + rect.bottom) / 2 };
  })()`);
  await rpc('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  await delay(2300);
  assert.equal(await count(), 1, 'hover also pauses the timeout');
  await rpc('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 40, y: 60 });
  await poll(async () => await count() === 0, 42);

  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await evaluate('window.rejectCopy = true');
  await copyAt(3);
  await poll(async () => await count() === 1);
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(notice)}).textContent.trim()`), '复制失败，请重试');
  assert.equal(await evaluate(`getComputedStyle(document.querySelector(${JSON.stringify(notice)})).transitionDuration`), '0s');
  await click(`.react-flow__node[data-id="${nodes[1].id}"] h3`);
  await poll(async () => await count() === 0);
});
