import assert from 'node:assert/strict';
import test from 'node:test';
import { FeedCollections } from '../src/core/feed-collections.ts';
import { FeedStore } from '../src/core/feed-store.ts';
import { openFeedFixture, reloadFeed } from './feed-electron-fixture.mjs';

const card = '.feed-execution-comparison';
const monday = `${card} .feed-execution-day:first-child`;
const tuesday = `${card} .feed-execution-day:nth-child(2)`;
function seed(root) {
  const store = new FeedStore(root);
  try {
    const collections = new FeedCollections(store);
    const initial = collections.create({ type: 'create_feed_collection', requestId: 'seed', name: '技术动态',
      instruction: '跟踪公开技术动态', input: { text: '内部采集提示' } });
    const collection = collections.get(initial.collectionId);
    collection.createdAt = '2026-03-03T13:00:00Z';
    collection.queueHeld = true;
    collections.save(collection);
    const template = collections.run(initial.runId);
    function run(id, startedAt, trigger, times = {}) {
      collections.saveRun({ ...template, id, startedAt, nativeStartedAt: startedAt, trigger, status: 'completed', dispatchState: 'acknowledged',
        threadId: 'native-thread', turnId: `native-${id}`, goalChecked: true, ...times });
    }
    run('previous', '2026-03-04T18:20:00Z', 'schedule');
    run('current-first', '2026-03-09T04:01:00Z', 'collect');
    run('current-rerun', '2026-03-09T15:30:00Z', 'collect');
    run('bounded-only', '2026-03-09T16:00:00Z', 'collect', { nativeStartedAt: undefined, completedAt: '2026-03-09T16:30:00Z' });
    run('ambiguous-day', '2026-03-09T03:58:00Z', 'collect', { nativeStartedAt: undefined, completedAt: '2026-03-09T04:02:00Z' });
    run('excluded-chat', '2026-03-10T14:00:00Z', 'message');
  } finally {
    store.close();
  }
}

test('the compiled feed drawer keeps weekly readouts, details and retry in sync', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-03-11T03:00:00Z') });
  const commands = [];
  const f = await openFeedFixture(t, { seed, onCommand: command => commands.push(command.type) });
  await f.rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
  await f.rpc('Emulation.setTimezoneOverride', { timezoneId: 'America/New_York' });
  await f.rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await reloadFeed(f);
  const content = selector => f.evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent`);
  await f.poll(async () => (await content(card))?.includes('America/New_York'));
  const comparison = await content(card);
  assert.match(comparison, /本周\s*3 次.*03\/09.*03\/15/);
  assert.match(comparison, /上周\s*1 次.*03\/02.*03\/08/);
  assert.match(comparison, /现有采集.*另有 1 次执行日期未确认/);
  assert.match(await f.evaluate(`document.querySelector('${monday}').ariaLabel`), /本周.*3 次.*上周.*无记录/);
  assert.match(await f.evaluate(`document.querySelector('${tuesday}').ariaLabel`), /本周.*0 次.*上周.*0 次/);
  assert.match(await f.evaluate(`document.querySelector('${card} .feed-execution-day:nth-child(3)').ariaLabel`), /本周.*未来.*上周.*1 次/);
  assert.equal(await f.evaluate(`getComputedStyle(document.querySelector('${card} .feed-execution-data')).animationDuration`), '0.18s');
  const resize = width => f.rpc('Emulation.setDeviceMetricsOverride', { width, height: 860, deviceScaleFactor: 1, mobile: false });
  const measure = width => f.poll(() => f.evaluate(`(() => {
    const sidebar = document.querySelector('.workspace-sidebar'), chart = document.querySelector('${card}');
    const area = chart.getBoundingClientRect(), edge = sidebar.getBoundingClientRect();
    return edge.width === ${width} && area.left >= edge.left && area.right <= edge.right
      && chart.scrollWidth <= chart.clientWidth && [...chart.querySelectorAll('button')].every(button => {
        const inside = button.getBoundingClientRect(); return inside.left >= area.left && inside.right <= area.right;
      });
  })()`));
  await resize(1380);
  await measure(220);
  await f.screenshot('feed-220.png');
  await f.evaluate(`document.querySelector('${tuesday}').focus()`);
  async function key(name, windowsVirtualKeyCode) {
    for (const type of ['keyDown', 'keyUp']) {
      await f.rpc('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode,
        ...(type === 'keyDown' && name === 'Enter' ? { text: '\r' } : {}) });
    }
  }
  await key('ArrowLeft', 37);
  assert.equal(await f.evaluate(`document.activeElement === document.querySelector('${monday}')`), true);
  await key('Enter', 13);
  const dialog = 'dialog[aria-label="采集执行明细"]';
  await f.poll(() => f.evaluate(`document.querySelector('${dialog}')?.open`));
  const detail = await content(dialog);
  assert.match(detail, /本周.*03\/09.*3 次.*技术动态.*启动时间未确认.*技术动态.*11:30:00.*技术动态.*00:01:00/);
  assert.match(detail, /上周.*03\/02.*无记录/);
  assert.doesNotMatch(detail, /内部采集提示/);
  await f.screenshot('feed-detail.png');
  await key('Escape', 27);
  await f.poll(() => f.evaluate(`!document.querySelector('${dialog}') && document.activeElement === document.querySelector('${monday}')`));
  await key('ArrowRight', 39);
  assert.equal(await f.evaluate(`document.activeElement === document.querySelector('${tuesday}')`), true);

  const commandCount = type => commands.filter(command => command === type).length;
  const comparisonReads = commandCount('get_feed_execution_comparison'), collectionReads = commandCount('list_feed_collections');
  const currentSnapshot = f.engine.feed.snapshot();
  f.emitFeed(currentSnapshot);
  await f.poll(() => commandCount('list_feed_collections') > collectionReads);
  assert.equal(commandCount('get_feed_execution_comparison'), comparisonReads);

  f.rejectNext(command => command.type === 'get_feed_execution_comparison', '受控读取失败');
  const collectionId = currentSnapshot.collections[0].id;
  const collection = (await f.engine.command({ type: 'get_feed_collection', collectionId })).feed.collection.collection;
  await f.engine.command({ type: 'edit_feed_collection', collectionId, expectedRevision: collection.revision,
    requestId: 'fixture-refresh', changes: { instruction: '更新采集说明' } });
  const persisted = f.engine.feed.snapshot();
  await f.poll(async () => (await content(`${card} [role=alert]`))?.includes('受控读取失败'));
  assert.match(await content(card), /本周\s*3 次/);
  await f.click(`${card} button`, '重试');
  await f.poll(() => f.evaluate(`!document.querySelector('${card} [role=alert]')`));
  assert.deepEqual(f.engine.feed.snapshot(), persisted);

  await resize(1100);
  await f.poll(() => f.evaluate("document.querySelector('.app-shell').classList.contains('app-shell-compact')"));
  await f.click('button[aria-label="展开左侧抽屉"]');
  await measure(180);
  await f.rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  assert.equal(await f.evaluate(`getComputedStyle(document.querySelector('${card} .feed-execution-data')).animationName`), 'none');
  await f.screenshot('feed-180.png');
  const originalTheme = await f.evaluate("document.documentElement.getAttribute('data-theme')");
  await f.evaluate("document.documentElement.dataset.theme = 'dark'");
  await measure(180);
  await f.screenshot('feed-180-dark.png');
  await f.evaluate(originalTheme ? `document.documentElement.dataset.theme = ${JSON.stringify(originalTheme)}` : "delete document.documentElement.dataset.theme");
  await f.click('button[aria-label="收起左侧抽屉"]');
  assert.equal(await f.evaluate("document.querySelector('#workspace-sidebar-content').inert"), true);
  await f.click('button[aria-label="展开左侧抽屉"]');
  await f.click('.sidebar-feed-item', '技术动态');
  await f.poll(async () => (await content('.feed-collection h2')) === '技术动态');
  await f.click('.icon-rail button[aria-label="项目"]');
  assert.equal(await f.evaluate(`document.querySelector('${card}') === null`), true);
  f.rejectNext(command => command.type === 'get_feed_execution_comparison', '切回时读取失败');
  await f.click('.icon-rail button[aria-label="信息流"]');
  assert.equal(await f.evaluate("document.querySelector('#workspace-sidebar-content').inert"), false);
  await f.poll(async () => (await content(`${card} [role=alert]`))?.includes('切回时读取失败'));
  assert.match(await content(card), /本周\s*3 次/);
  await f.click(`${card} button`, '重试');
  await f.poll(() => f.evaluate(`!document.querySelector('${card} [role=alert]')`));
  f.rejectNext(command => command.type === 'get_feed_execution_comparison', '新数据源读取失败');
  f.emitFeed({ ...persisted, generation: persisted.generation + 1 });
  await f.poll(async () => (await content(`${card} [role=alert]`))?.includes('新数据源读取失败'));
  assert.doesNotMatch(await content(card), /本周|上次读取/);
  assert.ok(commands.includes('get_feed_execution_comparison'));
  assert.ok(!commands.some(command => ['run_feed_collection', 'send_feed_message', 'reconcile_feed_run'].includes(command)));
});

test('an empty collection store renders an empty comparison', async t => {
  const f = await openFeedFixture(t);
  await f.poll(() => f.evaluate(`document.querySelector('${card}')?.textContent.includes('暂无采集')`));
  assert.equal(await f.evaluate(`document.querySelectorAll('${card} .feed-execution-day').length`), 0);
  assert.equal(await f.evaluate("document.querySelector('button[aria-label=新建信息流]').disabled"), false);
  await f.screenshot('feed-empty.png');
});
