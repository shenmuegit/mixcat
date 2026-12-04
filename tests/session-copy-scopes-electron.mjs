import assert from 'node:assert/strict';
import test from 'node:test';
import { projectDirectory } from '../src/core/paths.ts';
import { openFeedFixture } from './feed-electron-fixture.mjs';

const projectName = '复制回执归属验收';
const activeNotice = '[data-message-id="message-40"] .message-copy-notice:not([data-leaving])';
const close = `${activeNotice} button[aria-label="关闭通知"]`;
const source = '[data-entry-id="message-40"] .chat-copy-button';
const rail = name => `.icon-rail [aria-label="${name}"]`;
const find = selector => `document.querySelector(${JSON.stringify(selector)})`;

async function prepare(engine, directory) {
  const { snapshot } = await engine.command({ type: 'create_project', name: projectName, root: projectDirectory(directory, 'copy') });
  const state = engine.states.get(snapshot.selected.project.id);
  for (let index = 1; index <= 40; index++) state.conversation.push({
    id: `message-${index}`, seq: index, nodeId: 'plan', taskId: null,
    threadId: null, turnId: null, itemId: null, direction: 'output', status: 'completed',
    source: { kind: 'node', nodeId: 'plan' }, createdAt: new Date(1795161600000 + index * 1000).toISOString(),
    text: `核对材料第 ${index} 段。`, content: {},
  });
}

test('PX-023 returns a copy receipt and focus to its original conversation', { timeout: 60_000 }, async t => {
  const app = await openFeedFixture(t, { prepare });
  const { click, evaluate, poll, pressKey, rpc } = app;
  await rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await rpc('Animation.enable');
  await rpc('Animation.setPlaybackRate', { playbackRate: 0.2 });
  await evaluate(`Object.defineProperty(navigator.clipboard, 'writeText', { value: text => {
    window.receivedText = text;
    return window.holdClipboard ? new Promise((resolve, reject) => {
      window.completeClipboard = success => {
        delete window.completeClipboard;
        window.holdClipboard = false;
        if (success) resolve(); else reject(new Error('Clipboard unavailable'));
      };
    }) : Promise.resolve();
  }})`);

  async function openProject() {
    await click(rail('项目'));
    await click('.project-card', projectName);
    await poll(() => evaluate(`!!${find(source)}`));
  }
  const selectNode = id => click(`.react-flow__node[data-id="${id}"] h3`);
  const onlyStaticNotice = async (text) => {
    await poll(() => evaluate(`${find(activeNotice)}?.textContent === ${JSON.stringify(text)}`));
    assert.equal(await evaluate(`${find(activeNotice)}.closest('.message-copy-notice-row').getAnimations({subtree:true}).length`), 0);
  };
  const holdCopy = async () => {
    await evaluate('window.holdClipboard = true');
    await click(source);
    await poll(() => evaluate('typeof window.completeClipboard === "function"'));
  };
  async function closeAndVerifyVisibleSource() {
    await evaluate(`${find(close)}.focus()`);
    await pressKey('Enter', 'Enter', 13);
    const result = await evaluate(`(() => {
      const button = ${find(source)}, r = button.getBoundingClientRect(), viewport = button.closest('.session-scroll').getBoundingClientRect();
      return { focus: document.activeElement === button, visible: r.top >= viewport.top && r.bottom <= viewport.bottom };
    })()`);
    assert.deepEqual(result, { focus: true, visible: true });
  }
  await openProject();

  await t.test('closing a receipt reveals its source in the message scroller', async () => {
    await click(source);
    await poll(() => evaluate(`!!${find(close)}`));
    assert.equal(await evaluate('window.receivedText'), '核对材料第 40 段。');
    await evaluate("document.querySelector('.session-scroll').scrollTop = 0");
    await closeAndVerifyVisibleSource();
  });

  await t.test('a delayed success remains static in its own node after a node switch', async () => {
    await holdCopy();
    await selectNode('implement');
    await evaluate('window.completeClipboard(true)');
    assert.equal(await evaluate(`!!${find(activeNotice)}`), false);
    await selectNode('plan');
    await onlyStaticNotice('已复制');
  });

  await t.test('a delayed failure survives leaving the project and expires while it is hidden', async () => {
    await holdCopy();
    await click(rail('信息流'));
    await evaluate('window.completeClipboard(false)');
    assert.equal(await evaluate(`!!${find(activeNotice)}`), false);
    await openProject();
    await onlyStaticNotice('复制失败，请重试');
    await click(rail('信息流'));
    await new Promise(resolve => setTimeout(resolve, 4100));
    await openProject();
    assert.equal(await evaluate(`!!${find(activeNotice)}`), false);
  });

  await t.test('returning from Issue shows an in-place late receipt without running the card entrance', async () => {
    await holdCopy();
    await click('.project-view-nav button', 'Issue');
    await evaluate('window.completeClipboard(true)');
    await click('.project-view-nav button', '工作流');
    await onlyStaticNotice('已复制');
  });

  await t.test('hiding and showing an already visible receipt uses its terminal frame', async () => {
    await click(source);
    await poll(() => evaluate(`${find(activeNotice)}?.getAnimations({subtree:true}).length > 0`));
    await click('.project-view-nav button', 'Issue');
    await click('.project-view-nav button', '工作流');
    await onlyStaticNotice('已复制');
  });

  await t.test('reset clears a visible notice and fences a delayed write for erased history', async () => {
    await holdCopy();
    await click('.workflow-reset-action');
    await click('.workflow-reset-content button', '确认重置');
    await poll(() => evaluate(`!${find(source)} && !${find('.workflow-reset-content')}`));
    await evaluate('window.completeClipboard(true)');
    await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    assert.equal(await evaluate(`!!${find(activeNotice)}`), false);
    await click(rail('信息流'));
    await click(rail('项目'));
    await click('.project-card', projectName);
    await poll(() => evaluate('!!document.querySelector(".session-scroll")'));
    assert.equal(await evaluate(`!!${find(activeNotice)}`), false);
  });
});

test('PX-023 hides receipts for history erased by a committed reset after navigation', { timeout: 30_000 }, async t => {
  const app = await openFeedFixture(t, { prepare });
  const { click, evaluate, poll } = app;
  await click(rail('项目'));
  await click('.project-card', projectName);
  await poll(() => evaluate(`!!${find(source)}`));
  await evaluate(`Object.defineProperty(navigator.clipboard, 'writeText', { value: () => new Promise(resolve => { window.finishWrite = resolve; }) })`);
  await click(source);
  await poll(() => evaluate('typeof window.finishWrite === "function"'));

  app.rejectCommitted(command => command.type === 'reset_workflow');
  await click('.workflow-reset-action');
  await click('.workflow-reset-content button', '确认重置');
  await poll(() => evaluate(`${find('.workflow-reset-content [role=alert]')}?.textContent.includes('重置结果尚未确认')`));
  await click('.workflow-reset-content .secondary', '取消');
  await click(rail('信息流'));
  await evaluate('window.finishWrite()');
  await click(rail('项目'));
  await click('.project-card', projectName);
  await poll(() => evaluate(`!!${find('.session-scroll')} && !${find(source)}`));
  assert.equal(await evaluate(`!!${find(activeNotice)}`), false);
});
