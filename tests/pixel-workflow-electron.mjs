import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { projectDirectory } from '../src/core/paths.ts';
import { accountFixture } from './account-fixture.ts';
import { openFeedFixture } from './feed-electron-fixture.mjs';

test('the desktop workflow animates new foreground states without changing canvas geometry', { timeout: 90_000 }, async t => {
  const projectName = '像素工作流验收';
  let projectId, state;
  const createdAt = '2026-12-04T00:00:00.000Z';
  const fixture = await openFeedFixture(t, {
    subscribeApp: true,
    async prepare(engine, directory) {
      const { snapshot } = await engine.command({
        type: 'create_project', name: projectName, root: projectDirectory(directory, 'workflow-project'),
      });
      projectId = snapshot.selected.project.id;
      await engine.command({ type: 'save_edge', projectId,
        edge: { id: 'pixel-edge', sourceNodeId: 'plan', targetNodeId: 'implement', condition: '开始执行', revision: 0 } });
      state = engine.states.get(projectId);
      let sourceNodeId = 'review';
      for (let index = 0; index < 17; index++) {
        const id = `fixture-${index}`;
        state.nodes.push({ ...state.nodes[0], id, name: `工作流节点 ${index + 4}`, threads: {},
          position: { x: 60 + (index % 5) * 320, y: 440 + Math.floor(index / 5) * 240 } });
        state.edges.push({ id: `fixture-edge-${index}`, sourceNodeId, targetNodeId: id, condition: '交接后继续验收', revision: 1 });
        sourceNodeId = id;
      }
      complete('review', 'saved-completion');
    },
  });
  function setStatus(nodeId, status) {
    state.nodes.find(node => node.id === nodeId).status = status;
  }
  function recordTask(nodeId, id, status, extra = {}) {
    const nodeSnapshot = state.nodes.find(node => node.id === nodeId);
    state.tasks.push({ id, nodeId, nodeSnapshot, status, instruction: '检查工作流',
      createdAt, finishedAt: status === 'completed' ? createdAt : null,
      attempt: 1, input: null, result: null, error: null, terminal: null,
      threadId: null, turnId: null, mode: 'codex', runId: id, ...extra });
  }
  function complete(nodeId, id) {
    const task = state.tasks.find(task => task.id === id);
    if (task) Object.assign(task, { status: 'completed', finishedAt: '2026-12-04T00:00:01.000Z' });
    else recordTask(nodeId, id, 'completed');
    setStatus(nodeId, 'completed');
  }
  function queueMessage(id) {
    const input = [{ type: 'text', text: '等待当前轮次', text_elements: [] }];
    recordTask('plan', id, 'queued', { input, nativeInput: input });
    state.conversation.push({ id: `input:${id}`, seq: state.conversation.length + 1, nodeId: 'plan', taskId: id,
      threadId: null, turnId: null, itemId: null, direction: 'input', source: { kind: 'user' }, text: input[0].text,
      content: input, createdAt, status: 'queued' });
  }
  function ask(nodeId, id) {
    const key = `question-${id}`;
    fixture.engine.requests.set(key, { key, id, projectId, nodeId, method: 'item/tool/requestUserInput',
      receivedAt: createdAt, params: { questions: [{ id: key, question: '需要继续验收吗？', options: [{ label: '继续' }, { label: '调整范围' }] }] } });
  }
  const { click, evaluate, poll, pressKey, rpc, screenshot } = fixture;
  const card = id => `.react-flow__node[data-id="${id}"] .conversation-node`;
  const marker = id => `${card(id)} .node-review-marker`;
  const settle = () => evaluate('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))');
  const publish = () => fixture.engine.emit();
  const status = (id, label) => poll(() => evaluate(`document.querySelector(${JSON.stringify(`${card(id)} .status`)})?.textContent === ${JSON.stringify(label)}`));
  const glyph = (id, selector = '.status svg') => evaluate(`(() => {
    const glyph = document.querySelector(${JSON.stringify(`${card(id)} ${selector}`)});
    return glyph && [glyph.dataset.pixelIcon, glyph.getAttribute('viewBox'), glyph.getAttribute('aria-hidden')];
  })()`);
  const signatures = () => evaluate('window.pixelWorkflowMotions.map(({id, name}) => `${id}/${name}`)');
  const motion = (id, name, count) => poll(() => evaluate(`(() => {
    const events = window.pixelWorkflowMotions.filter(event => event.id === ${JSON.stringify(id)} && event.name === ${JSON.stringify(name)});
    return events.length === ${count} ? events : null;
  })()`));
  const geometry = () => evaluate(`(() => {
    const bounds = element => {
      const {x, y, width, height} = element.getBoundingClientRect();
      return [x, y, width, height].map(value => Math.round(value * 1000) / 1000);
    };
    return {
      cards: [...document.querySelectorAll('.conversation-node')].map(node => [bounds(node), ...[...node.querySelectorAll('.react-flow__handle')].map(bounds)]),
      paths: [...document.querySelectorAll('.react-flow__edge-path')].map(path => path.getAttribute('d')),
      labels: [...document.querySelectorAll('.condition-label')].map(bounds),
    };
  })()`);

  await rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await evaluate(`(() => {
    window.pixelWorkflowMotions = [];
    document.addEventListener('animationstart', event => {
      if (!event.animationName.startsWith('pixel-node-')) return;
      const style = getComputedStyle(event.target, event.pseudoElement || null);
      const animation = event.animationName === 'pixel-node-running' && event.target.getAnimations().find(item => item.animationName === event.animationName);
      window.pixelWorkflowMotions.push({id: event.target.closest('.react-flow__node')?.dataset.id, name: event.animationName,
        duration: style.animationDuration, clips: animation ? animation.effect.getKeyframes().map(frame => frame.clipPath) : undefined});
    });
  })()`);
  await click('.icon-rail [aria-label="项目"]');
  await click('.project-card', projectName);
  await status('plan', '空闲');
  assert.deepEqual(await glyph('plan'), ['idle', '0 0 12 12', 'true'], 'The idle status must use the accessible 12 px pixel square');
  await status('review', '已完成');
  assert.deepEqual(await glyph('review'), ['check', '0 0 12 12', 'true']);
  await poll(async () => (await geometry()).paths.length === 18);
  const width = () => evaluate('document.querySelector("#node-details-drawer").getBoundingClientRect().width');
  await poll(async () => await width() === 420);
  await evaluate("document.querySelector('.drawer-resizer').focus()");
  for (const size of [396, 372, 348, 324, 320]) {
    await pressKey('ArrowRight', 'ArrowRight', 39);
    await poll(async () => await width() === size);
  }
  await evaluate('document.fonts.ready.then(() => true)');
  await settle();
  assert.deepEqual(await signatures(), [], 'Opening a saved project shows its terminal frames');
  const initialGeometry = await geometry();
  assert.equal(initialGeometry.cards.length, 20);
  assert(initialGeometry.cards.every(card => card.length === 5), 'All four original handles must be present');
  assert.equal(initialGeometry.labels.length, 18);

  await click(`${card('implement')} h3`);
  assert.deepEqual((await motion('implement', 'pixel-node-selection', 2)).map(event => event.duration), ['0.12s', '0.12s']);
  assert.deepEqual(await geometry(), initialGeometry, 'Selection corners must preserve card, handle, and condition geometry');
  setStatus('plan', 'running');
  recordTask('plan', 'new-completion', 'running', { threadId: 'pixel-thread', turnId: 'pixel-turn' });
  recordTask('plan', 'accepted-steer', 'completed', { threadId: 'pixel-thread', turnId: 'pixel-turn', steering: 'accepted' });
  setStatus('implement', 'queued');
  publish();
  await status('plan', '运行中');
  await status('implement', '排队中');
  assert.deepEqual(await glyph('plan'), ['running', '0 0 12 12', 'true']);
  assert.deepEqual(await glyph('implement'), ['clock', '0 0 12 12', 'true']);
  const [running] = await motion('plan', 'pixel-node-running', 1);
  assert.equal(running.duration, '0.18s');
  assert(running.clips?.length >= 3 && running.clips.every(clip => /\bview-box\b/.test(clip)), 'All light frames must clip against the 12 px SVG view box');
  assert.deepEqual(await geometry(), initialGeometry, 'Updating the status must preserve graph geometry during the feedback');
  await screenshot('workflow-running.png');

  complete('plan', 'new-completion');
  publish();
  await status('plan', '已完成');
  assert.equal((await motion('plan', 'pixel-node-completed', 1))[0].duration, '0.2s');

  ask('plan', 1);
  publish();
  assert.equal((await motion('plan', 'pixel-node-review', 1))[0].duration, '0.16s');
  assert.deepEqual(await glyph('plan', '.node-review-marker svg'), ['flag', '0 0 12 12', 'true']);
  ask('plan', 2);
  publish();
  await settle();
  assert.equal(await evaluate("document.querySelectorAll('.node-review-marker').length"), 1);
  assert.deepEqual(await geometry(), initialGeometry, 'A review flag fits in the existing status row');
  await screenshot('workflow-review.png');
  await evaluate(`document.querySelector(${JSON.stringify(marker('plan'))}).focus()`);
  await pressKey('Enter', 'Enter', 13);
  await poll(() => evaluate("document.querySelectorAll('.review-inbox-question').length === 2"));
  assert.equal((await signatures()).filter(entry => entry === 'plan/pixel-node-review').length, 1, 'A second pending question must keep a static flag');

  setStatus('implement', 'running');
  publish();
  await status('implement', '运行中');
  await pressKey('Escape', 'Escape', 27);
  await poll(() => evaluate(`document.activeElement === document.querySelector(${JSON.stringify(marker('plan'))})`));
  await settle();
  assert.equal((await signatures()).filter(entry => entry === 'implement/pixel-node-running').length, 0, 'Motion must not replay when a review overlay closes');

  await click('.project-view-nav button', 'Issue');
  complete('implement', 'background-completion');
  publish();
  await status('implement', '已完成');
  await click('.project-view-nav button', '工作流');
  await settle();
  assert.equal((await signatures()).filter(entry => entry === 'implement/pixel-node-completed').length, 0, 'Motion must not replay after reopening the workflow');

  // The offscreen Electron window stays focused after pointer input. Exercise the renderer's blur event with the unfocused reading.
  await evaluate(`(() => {
    Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => false });
    window.dispatchEvent(new Event('blur'));
  })()`);
  await poll(() => evaluate('!document.hasFocus()'));
  setStatus('plan', 'paused');
  publish();
  await status('plan', '已暂停');
  assert.deepEqual(await glyph('plan'), ['pause', '0 0 12 12', 'true']);
  setStatus('plan', 'running');
  publish();
  await status('plan', '运行中');
  await evaluate(`(() => {
    delete document.hasFocus;
    window.dispatchEvent(new Event('focus'));
  })()`);
  await settle();
  assert.equal((await signatures()).filter(entry => entry === 'plan/pixel-node-running').length, 1, 'Restoring window focus must retain the static frame');

  const runtime = { connected: false, authenticated: true, accountLabel: null, error: null, mode: 'codex' };
  fixture.engine.runtimes.set(projectId, { status: runtime });
  setStatus('plan', 'blocked');
  publish();
  await status('plan', '需处理');
  assert.deepEqual(await glyph('plan'), ['alert', '0 0 12 12', 'true']);
  runtime.connected = true;
  complete('plan', 'reconnected-completion');
  publish();
  await status('plan', '已完成');
  await settle();
  assert.equal((await signatures()).filter(entry => entry === 'plan/pixel-node-completed').length, 1, 'A catch-up completion after reconnection must not animate');

  const beforeReducedMotion = await signatures();
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }, { name: 'prefers-reduced-motion', value: 'reduce' }, { name: 'forced-colors', value: 'active' }] });
  setStatus('implement', 'running');
  publish();
  await status('implement', '运行中');
  assert.deepEqual(await glyph('implement'), ['running', '0 0 12 12', 'true']);
  await screenshot('workflow-forced-colors.png');
  for (const theme of ['dark', 'violet', 'light']) {
    await click('.icon-rail [aria-label="设置"]');
    await click('.theme-choice:has(input[value=' + theme + '])');
    await poll(() => evaluate('document.documentElement.dataset.theme === ' + JSON.stringify(theme)));
    await click('.icon-rail [aria-label="项目"]');
    await poll(() => evaluate('!document.querySelector(".project-settings-shell")'));
    const colors = await evaluate('(' + function readForcedColors() {
      const badge = document.querySelector('.session-node-title .pixel-node-status');
      const reference = document.createElement('span');
      reference.style.color = 'CanvasText';
      reference.style.backgroundColor = 'Canvas';
      document.body.append(reference);
      const expected = getComputedStyle(reference);
      const result = {
        badge: [getComputedStyle(badge.querySelector('svg')).fill, getComputedStyle(badge).backgroundColor],
        system: [expected.color, expected.backgroundColor],
      };
      reference.remove();
      return result;
    } + ')()');
    assert.deepEqual(colors.badge, colors.system, 'The detail status must use system foreground and background in the ' + theme + ' theme');
  }
  await rpc('Emulation.setEmulatedMedia', { features: [] });
  await settle();
  assert.deepEqual(await signatures(), beforeReducedMotion, 'Reduced motion shows the static frames without leaving an animation to replay');
  assert.deepEqual(await geometry(), initialGeometry);

  const headingPoint = () => evaluate(`(() => {
    const bounds = document.querySelector(${JSON.stringify(`${card('plan')} h3`)}).getBoundingClientRect();
    return {x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2};
  })()`);
  const handlesRelativeToCard = async () => (await geometry()).cards.map(([card, ...handles]) =>
    handles.map(handle => [(handle[0] - card[0]) / card[2], (handle[1] - card[1]) / card[2]]));
  const beforeZoom = await handlesRelativeToCard();
  await rpc('Input.dispatchMouseEvent', { type: 'mouseWheel', ...await headingPoint(), deltaY: -125, deltaX: 0 });
  await poll(async () => (await geometry()).cards[0][0][2] > initialGeometry.cards[0][0][2]);

  const point = await headingPoint();
  const position = state.nodes.find(node => node.id === 'plan').position;
  await rpc('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', buttons: 1, clickCount: 1 });
  for (const distance of [15, 30]) {
    await rpc('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x + distance, y: point.y + distance, button: 'left', buttons: 1 });
    await settle();
  }
  await rpc('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x + 30, y: point.y + 30, button: 'left', clickCount: 1 });
  await poll(() => state.nodes.find(node => node.id === 'plan').position.x > position.x);
  await settle();
  const afterDrag = await handlesRelativeToCard();
  assert(afterDrag.every((handles, index) => handles.every((handle, handleIndex) =>
    handle.every((coordinate, axis) => Math.abs(coordinate - beforeZoom[index][handleIndex][axis]) < .002))),
  'Zooming and dragging must carry the existing handle positions with their cards');
  assert.deepEqual(await signatures(), beforeReducedMotion, 'Zooming and dragging a selected card must keep its static corners');

  const beforeReplay = await signatures();
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await evaluate(`(() => {
    window.workflowBroadcasts = [];
    window.mixcat.subscribe(update => {
      if (update.kind === 'delta') window.workflowBroadcasts.push(update.revision);
    });
    window.workflowQueueMotions = [];
    const animate = Element.prototype.animate;
    Element.prototype.animate = function(...args) {
      const result = animate.apply(this, args);
      const row = this.closest('[data-queued-message]');
      if (row) window.workflowQueueMotions.push([row.dataset.queuedMessage, result.effect.getTiming().duration]);
      return result;
    };
  })()`);
  const seenBroadcast = revision => poll(() => evaluate(`window.workflowBroadcasts.includes(${revision})`));
  const resync = fixture.hold(command => command.type === 'snapshot' && command.background && command.projectId === projectId);
  // The next delta names a baseline that was published by the engine but missed by the renderer.
  fixture.engine.broadcast = fixture.engine.snapshot(projectId);
  setStatus('plan', 'running');
  queueMessage('baseline-queue');
  ask('implement', 3);
  publish();
  const { snapshot: resyncBaseline } = await resync.arrived;
  complete('fixture-0', 'queued-replay-completion');
  queueMessage('delta-queue');
  ask('fixture-0', 4);
  publish();
  const queuedRevision = await poll(() => {
    const revision = fixture.engine.broadcast.revision;
    return revision > resyncBaseline.revision ? revision : null;
  });
  await seenBroadcast(queuedRevision);
  resync.release();
  await status('plan', '运行中');
  await status('fixture-0', '已完成');
  await poll(() => evaluate(`!!document.querySelector(${JSON.stringify(marker('implement'))}) && !!document.querySelector(${JSON.stringify(marker('fixture-0'))})`));
  await poll(() => evaluate(`!!document.querySelector('[data-queued-message="baseline-queue"]') && !!document.querySelector('[data-queued-message="delta-queue"]')`));
  await settle();
  assert.deepEqual(await signatures(), beforeReplay, 'The resync baseline and queued deltas must show static status and review icons');
  assert.deepEqual(await evaluate('window.workflowQueueMotions'), [], 'Messages first seen in a resync keep the clock static');

  queueMessage('live-queue');
  publish();
  await poll(() => evaluate(`!!document.querySelector('[data-queued-message="live-queue"]')`));
  assert.deepEqual(await evaluate('window.workflowQueueMotions'), [['live-queue', 140]], 'A live queue receipt animates exactly once');

  setStatus('fixture-1', 'running');
  recordTask('fixture-1', 'live-turn-a', 'running', { threadId: 'pixel-thread', turnId: 'pixel-live-a' });
  ask('fixture-1', 5);
  publish();
  await status('fixture-1', '运行中');
  assert.equal((await motion('fixture-1', 'pixel-node-running', 1))[0].duration, '0.18s');
  assert.equal((await motion('fixture-1', 'pixel-node-review', 1))[0].duration, '0.16s');

  const previousTurn = state.tasks.find(task => task.id === 'live-turn-a');
  Object.assign(previousTurn, { status: 'completed', finishedAt: '2026-12-04T00:00:01.000Z' });
  recordTask('fixture-1', 'live-turn-b', 'running', { threadId: 'pixel-thread', turnId: 'pixel-live-b' });
  publish();
  assert.equal((await motion('fixture-1', 'pixel-node-running', 2))[1].duration, '0.18s', 'A new confirmed turn must animate even if the node remains running');

  const beforeRepeat = await signatures();
  const previousBroadcast = fixture.engine.broadcast.revision;
  publish();
  const repeatedRevision = await poll(() => fixture.engine.broadcast.revision > previousBroadcast ? fixture.engine.broadcast.revision : null);
  await seenBroadcast(repeatedRevision);
  await settle();
  assert.deepEqual(await signatures(), beforeRepeat, 'Refreshing the running turn must preserve the existing frame');

  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  recordTask('plan', 'visible-activity', 'running', { threadId: 'pixel-thread', turnId: 'pixel-activity' });
  publish();
  const liveGlyph = '.current-activity .pixel-node-status[data-motion="live"] svg';
  const liveTiming = await poll(() => evaluate(`(async () => {
    const glyph = document.querySelector(${JSON.stringify(liveGlyph)});
    const animation = glyph?.getAnimations({ subtree: true }).find(item => item.animationName === 'pixel-node-live');
    if (!animation) return null;
    animation.pause();
    await animation.ready;
    return [animation.effect.getTiming().duration, animation.effect.getTiming().iterations === Infinity];
  })()`));
  assert.deepEqual(liveTiming, [900, true]);

  for (const [brightBar, time] of [0, 310, 610].entries()) {
    const { clip, points, color } = await evaluate(`(() => {
      const glyph = document.querySelector(${JSON.stringify(liveGlyph)});
      const animation = glyph.getAnimations({ subtree: true }).find(item => item.animationName === 'pixel-node-live');
      animation.currentTime = ${time};
      const box = glyph.getBoundingClientRect();
      const x = Math.floor(box.left), y = Math.floor(box.top);
      return { clip: { x, y, width: Math.ceil(box.right) - x, height: Math.ceil(box.bottom) - y, scale: 1 },
        points: [3, 6, 9].map(column => [box.left - x + column * box.width / 12, box.top - y + 8 * box.height / 12]),
        color: getComputedStyle(glyph).color };
    })()`);
    await settle();
    const capture = await rpc('Page.captureScreenshot', { format: 'png', clip });
    writeFileSync(join(fixture.fixture, `workflow-live-${time}ms.png`), Buffer.from(capture.data, 'base64'));
    const bars = await evaluate(`(async () => {
      const bytes = Uint8Array.from(atob(${JSON.stringify(capture.data)}), character => character.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext('2d');
      context.drawImage(bitmap, 0, 0);
      return ${JSON.stringify(points)}.map(([x, y]) => Array.from(context.getImageData(
        Math.floor(x * bitmap.width / ${clip.width}), Math.floor(y * bitmap.height / ${clip.height}), 1, 1).data).slice(0, 3));
    })()`);
    const foreground = color.match(/\d+/g).map(Number);
    const bright = bars.map(rgb => rgb.every((channel, index) => Math.abs(channel - foreground[index]) <= 8));
    assert.deepEqual(bright, [0, 1, 2].map(index => index === brightBar), `Unexpected rendered light colors at ${time} ms: ${JSON.stringify(bars)}`);
  }
});

test('a fresh native completion animates when the canvas remains completed between snapshots', { timeout: 40_000 }, async t => {
  const projectName = '快速完成回执验收';
  let projectId, turnCount = 0;
  const fixture = await openFeedFixture(t, {
    subscribeApp: true,
    accountFactory: accountFixture().factory,
    nativeFactory(options) {
      return {
        async connect() {},
        async close() {},
        async rpc(method, params) {
          if (method === 'account/read') return { account: { email: 'fixture@example.invalid' } };
          if (method === 'windowsSandbox/readiness') return { status: 'configured' };
          if (method === 'thread/start' || method === 'thread/resume') return { thread: { id: params.threadId ?? 'quick-completion-thread' } };
          if (method === 'turn/start') {
            const id = 'quick-completion-' + ++turnCount;
            const threadId = params.threadId;
            options.onEvent({ method: 'turn/started', params: { threadId, turn: { id } } });
            queueMicrotask(() => options.onEvent({ method: 'turn/completed', params: { threadId, turn: { id, status: 'completed', items: [] } } }));
            return { turn: { id } };
          }
          return {};
        },
      };
    },
    async prepare(engine, directory) {
      const { snapshot } = await engine.command({ type: 'create_project', name: projectName, root: projectDirectory(directory, 'quick-completion') });
      projectId = snapshot.selected.project.id;
      await engine.command({ type: 'connect_account' });
      await engine.command({ type: 'connect', projectId });
    },
  });
  const { click, evaluate, poll, rpc } = fixture;
  await rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await click('.icon-rail [aria-label="项目"]');
  await click('.project-card', projectName);
  await poll(() => evaluate('document.querySelector(".react-flow__node[data-id=plan] .status")?.textContent === "空闲"'));
  await evaluate('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))');
  await evaluate('(' + function observeCompletions() {
    window.quickCompletions = { animations: 0, updates: [] };
    window.mixcat.subscribe(update => {
      const selected = update.kind === 'full' ? update.snapshot.selected : update.selected;
      const node = selected?.nodes.find(node => node.id === 'plan');
      if (node) window.quickCompletions.updates.push({
        status: node.status,
        completed: selected.tasks.filter(task => task.nodeId === node.id && task.status === 'completed').map(task => task.turnId),
      });
    });
    document.addEventListener('animationstart', event => {
      if (event.animationName !== 'pixel-node-completed' || !event.target.closest('.react-flow__node[data-id=plan]')) return;
      window.quickCompletions.animations++;
      // Keep the previous feedback active to check that the new receipt starts its own animation.
      event.target.getAnimations().find(animation => animation.animationName === event.animationName)?.pause();
    });
  } + ')()');
  const send = text => fixture.engine.command({
    type: 'send_message', projectId, nodeId: 'plan', mode: 'codex', input: [{ type: 'text', text, text_elements: [] }],
  });
  await send('第一个快速完成的轮次');
  await poll(() => evaluate('window.quickCompletions.animations === 1'));
  await evaluate('window.quickCompletions.updates = []');
  await send('第二个快速完成的轮次');
  const updates = await poll(() => evaluate('window.quickCompletions.updates.find(update => update.completed.includes("quick-completion-2")) && window.quickCompletions.updates'));
  assert.deepEqual([...new Set(updates.map(update => update.status))], ['completed'], 'The second turn should arrive without reporting an intermediate node status');
  assert.deepEqual(updates.at(-1).completed, ['quick-completion-1', 'quick-completion-2']);
  await evaluate('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))');
  assert.equal(await evaluate('window.quickCompletions.animations'), 2, 'Each distinct live completion must start a new checkmark animation');
});
