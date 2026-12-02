import assert from 'node:assert/strict';
import test from 'node:test';
import { projectDirectory } from '../src/core/paths.ts';
import { openFeedFixture } from './feed-electron-fixture.mjs';

test('the desktop fades the whole message region only on a foreground node change', { timeout: 90000 }, async t => {
  const projectName = '会话切换验收';
  let nodes;
  const f = await openFeedFixture(t, {
    nativeFactory() { assert.fail('Switching or reading a node must not start Codex'); },
    async prepare(engine, fixture) {
      const { snapshot } = await engine.command({
        type: 'create_project', name: projectName, root: projectDirectory(fixture, 'switch-project'),
      });
      const { project } = snapshot.selected;
      nodes = snapshot.selected.nodes.slice(0, 2);
      const state = engine.states.get(project.id);
      let seq = 0;
      for (const node of nodes) {
        for (let number = 1; number <= 30; number++) {
          state.conversation.push({
            id: `${node.id}-message-${number}`, seq: ++seq, nodeId: node.id, taskId: null, turnId: null,
            direction: 'output', source: { kind: 'node', nodeId: node.id },
            text: `第 ${number} 条资料整理记录。请核对采集范围和引用依据。`, content: {},
            createdAt: new Date(Date.UTC(2026, 10, 24, 8, 0, seq)).toISOString(), status: 'completed',
          });
        }
      }
      const request = { key: 'confirm-sources', id: 20, projectId: project.id, nodeId: nodes[1].id,
        method: 'item/tool/requestUserInput',
        params: { questions: [{ id: 'sources', question: '需要核对哪些出处？', options: [{ label: '原始资料' }, { label: '公开说明' }] }] },
      };
      engine.requests.set(request.key, request);
    },
  });
  const { click, evaluate, poll, rpc, screenshot } = f;
  const selectNode = id => click(`.react-flow__node[data-id="${id}"] h3`);
  const drawerWidth = () => evaluate('document.querySelector("#node-details-drawer").getBoundingClientRect().width');
  const layout = () => evaluate(`['.session-node-title', '.node-composer'].map(selector => {
    const box = document.querySelector(selector).getBoundingClientRect();
    return [box.top, box.left, box.width];
  })`);
  const key = async (key, windowsVirtualKeyCode) => {
    for (const type of ['keyDown', 'keyUp']) await rpc('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode });
  };
  const watchMotion = id => evaluate(`(() => {
    window.sessionTransition = null;
    const stack = document.querySelector('.session-message-stack');
    const duration = target => target.getAnimations().map(animation => animation.effect.getTiming().duration);
    const observer = new MutationObserver(() => {
      if (!stack.querySelector(${JSON.stringify(`[data-entry-id="${id}-message-30"]`)})) return;
      const question = stack.querySelector('.native-request[data-question]');
      window.sessionTransition = {
        messages: duration(stack),
        history: duration(stack.querySelector('.node-chat-history')),
        title: duration(document.querySelector('.session-node-title')),
        input: duration(document.querySelector('.node-composer')),
        hasQuestion: !!question,
        questionMotion: question ? duration(question) : [],
      };
      observer.disconnect();
    });
    observer.observe(stack, { childList: true, subtree: true });
  })()`);

  await click('.icon-rail [aria-label="项目"]');
  await click('.project-card', projectName);
  await selectNode(nodes[0].id);
  await poll(() => drawerWidth().then(width => width === 420));
  const tabs = await evaluate(`(() => {
    const style = getComputedStyle(document.querySelector('.session-pane .detail-tabs'));
    return { display: style.display, columns: style.gridTemplateColumns.split(' ').length };
  })()`);
  assert.deepEqual(tabs, { display: 'grid', columns: 3 });
  await rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
  await evaluate("window.dispatchEvent(new Event('focus'))");
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  const fixedLayout = await layout();
  await watchMotion(nodes[1].id);
  await selectNode(nodes[1].id);
  assert.deepEqual(await poll(() => evaluate('window.sessionTransition')),
    { messages: [140], history: [], title: [], input: [], hasQuestion: true, questionMotion: [] });
  assert.deepEqual(await layout(), fixedLayout);
  await evaluate("Promise.all(document.querySelector('.session-message-stack').getAnimations().map(animation => animation.finished))");
  await selectNode(nodes[1].id);
  assert.equal(await evaluate("document.querySelector('.session-message-stack').getAnimations().length"), 0);

  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await watchMotion(nodes[0].id);
  await selectNode(nodes[0].id);
  assert.deepEqual(await poll(() => evaluate('window.sessionTransition')),
    { messages: [], history: [], title: [], input: [], hasQuestion: false, questionMotion: [] });
  await selectNode(nodes[1].id);
  await rpc('Emulation.setDeviceMetricsOverride', { width: 1280, height: 864, deviceScaleFactor: 1.25, mobile: false });
  for (const size of [420, 320]) {
    if (size === 320) {
      await evaluate('document.querySelector(".drawer-resizer").focus()');
      for (const next of [396, 372, 348, 324, 320]) {
        await key('ArrowRight', 39);
        await poll(async () => await drawerWidth() === next);
      }
    }
    await poll(async () => await drawerWidth() === size);
    for (const theme of ['light', 'dark', 'violet']) {
      const metrics = await evaluate(`(() => {
        document.documentElement.dataset.theme = ${JSON.stringify(theme)};
        const scroll = document.querySelector('.session-scroll');
        return { count: scroll.querySelectorAll('.chat-entry[data-entry-id]').length,
          width: scroll.clientWidth, innerWidth: scroll.scrollWidth, height: scroll.clientHeight };
      })()`);
      assert.equal(metrics.count, 30);
      assert(metrics.innerWidth <= metrics.width + 1 && metrics.height > 200, JSON.stringify(metrics));
      if (theme === 'dark' && size === 420 || theme === 'violet' && size === 320) {
        await screenshot(`conversation-075-${size}-${theme}.png`);
      }
    }
  }
});
