import test from 'node:test';
import assert from 'node:assert/strict';
import { openFeedFixture, createCollection, openCollection } from './feed-electron-fixture.mjs';

const input = '[aria-label="采集需求"]';
const value = f => f.evaluate('document.querySelector("[aria-label=采集需求]").value');
const sendLabel = f => f.evaluate('document.querySelector(".feed-new .feed-send")?.getAttribute("aria-label")');
const homeCard = '.feed-home:not([hidden]) .feed-card';
const sidebarCard = '.sidebar-feed-list .sidebar-feed-item';
const collectionCard = (surface, name) => `${surface}[aria-label=${JSON.stringify(name)}]`;
async function compose(f, text) {
  await f.click('.feed-workspace button', '新建采集');
  await f.fill(input, text);
}

test('a lost create acknowledgement retries the accepted input once and preserves newer text', async t => {
  const f = await openFeedFixture(t);
  await compose(f, '已经提交的 A');
  f.rejectCommitted(command => command.type === 'create_feed_collection');
  await f.click('.feed-new form button', '发送');
  await f.poll(() => f.evaluate('document.querySelector(".feed-new [role=alert]")?.textContent.includes("确认丢失")'));
  await f.fill(input, '确认丢失后新输入 B');
  assert.equal(await value(f), '确认丢失后新输入 B');
  await f.click('.feed-new form button', '重试原提交');
  await f.poll(() => f.evaluate('document.querySelector(".feed-collection h2")?.textContent==="已经提交的 A"'));
  assert.equal((await f.engine.command({ type: 'feed_snapshot' })).feed.snapshot.collections.length, 1);
  await f.click('.feed-collection>header button', '返回信息流');
  await f.click('.feed-workspace button', '新建采集');
  assert.equal(await value(f), '确认丢失后新输入 B');
});

test('a late create acknowledgement cannot replace a newer collection selection', async t => {
  const f = await openFeedFixture(t);
  await createCollection(f, '已选择的 B');
  await compose(f, '迟到的 A');
  const held = f.hold(command => command.type === 'create_feed_collection');
  await f.click('.feed-new form button', '发送');
  await held.arrived;
  await f.click('.feed-new>button', '返回信息流');
  await f.poll(() => f.evaluate(`!!document.querySelector(${JSON.stringify(collectionCard(homeCard, '迟到的 A'))})`));
  await openCollection(f, '已选择的 B');
  await f.fill('[aria-label="继续沟通目标"]', 'B 的独立输入');
  const refreshed = f.hold(command => command.type === 'list_feed_collections');
  held.release();
  await refreshed.arrived;
  refreshed.release();
  assert.equal(await f.evaluate('document.querySelector(".feed-collection h2").textContent'), '已选择的 B');
  assert.equal(await f.evaluate('document.querySelector("[aria-label=继续沟通目标]").value'), 'B 的独立输入');
});

async function delayCollectionCreate(f, name) {
  await compose(f, name);
  const held = f.hold(command => command.type === 'create_feed_collection', { before: true });
  await f.click('.feed-new form button', '发送');
  await held.arrived;
  await f.click('.feed-new>button', '返回信息流');
  return held;
}

async function pressCollectionCard(f, selector) {
  const point = await f.poll(() => f.evaluate(`(() => {
    const card = document.querySelector(${JSON.stringify(selector)});
    if (!card) return null;
    const rect = card.getBoundingClientRect();
    const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
    return card.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
  })()`));
  await f.rpc('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
  return point;
}

for (const [label, pressed, other, pageLimit] of [
  ['home cards', homeCard, sidebarCard],
  ['left drawer', sidebarCard, homeCard],
  ['compact drawer when the item moves beyond the first page', sidebarCard, homeCard, 1],
]) {
  test(`080 keeps the pressed collection in place through a refresh in ${label}`, async t => {
    const f = await openFeedFixture(t);
    const target = '验收目标 B', added = '后台新采集 A';
    const execute = f.engine.command.bind(f.engine);
    let updatedPages = 0, updatedStatistics = 0, showUnconfirmedStart = false;
    f.engine.command = async command => {
      const listRead = command.type === 'list_feed_collections';
      const reply = await execute(listRead && pageLimit ? { ...command, limit: pageLimit } : command);
      if (listRead && reply.feed?.collectionPage?.items.some(item => item.name === added)) updatedPages++;
      if (showUnconfirmedStart && command.type === 'get_feed_execution_comparison' && reply.feedExecutionComparison) {
        updatedStatistics++;
        return { ...reply, feedExecutionComparison: { ...reply.feedExecutionComparison, unknownStartCount: 1 } };
      }
      return reply;
    };
    await createCollection(f, target);
    const held = await delayCollectionCreate(f, added);
    if (pageLimit) {
      await f.rpc('Emulation.setDeviceMetricsOverride', { width: 880, height: 576, deviceScaleFactor: 1.25, mobile: false });
      await f.click('[aria-label="展开左侧抽屉"]');
      await f.poll(() => f.evaluate('!!document.querySelector(".feed-execution-comparison .feed-execution-day")'));
    }
    const point = await pressCollectionCard(f, collectionCard(pressed, target));
    showUnconfirmedStart = !!pageLimit;
    held.release();
    try {
      await f.poll(() => updatedPages >= 2 && (!pageLimit || updatedStatistics > 0));
      await f.poll(() => f.evaluate(`!!document.querySelector(${JSON.stringify(collectionCard(other, added))})`));
      await f.evaluate('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))');
      const visibleTarget = await f.evaluate(`document.elementFromPoint(${point.x}, ${point.y})?.closest(${JSON.stringify(pressed)})?.getAttribute('aria-label')`);
      assert.equal(visibleTarget, target, 'the card that received the press remains under the pointer after a real refresh');
      assert.equal(await f.evaluate(`!!document.querySelector(${JSON.stringify(collectionCard(pressed, added))})`), false);
      if (pageLimit) {
        assert.equal(await f.evaluate(`!!document.querySelector(${JSON.stringify(collectionCard(other, target))})`), false);
        assert.equal(await f.evaluate('document.querySelector(".feed-execution-comparison").textContent.includes("执行日期未确认")'), false);
        await f.screenshot('080-compact-feed-press.png');
      }
      if (pressed === homeCard) await f.screenshot('080-feed-home-press.png');
    } finally {
      await f.rpc('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
    }
    await f.poll(() => f.evaluate(`document.querySelector('.feed-collection h2')?.textContent===${JSON.stringify(target)}`));
    await f.poll(() => f.evaluate(`!!document.querySelector(${JSON.stringify(collectionCard(sidebarCard, added))})`));
    if (pageLimit) await f.poll(() => f.evaluate('document.querySelector(".feed-execution-comparison").textContent.includes("执行日期未确认")'));
    if (pressed === sidebarCard && !pageLimit) await f.screenshot('080-feed-opened-original.png');

    if (pressed === homeCard) {
      await f.click('.feed-collection>header button', '返回信息流');
      const nextName = '拖开期间新增的 C';
      const next = await delayCollectionCreate(f, nextName);
      await pressCollectionCard(f, collectionCard(homeCard, target));
      next.release();
      await f.poll(() => f.evaluate(`!!document.querySelector(${JSON.stringify(collectionCard(sidebarCard, nextName))})`));
      const outside = await f.evaluate(`(() => {
        const rect = document.querySelector('.feed-workspace .page-heading > button').getBoundingClientRect();
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
      })()`);
      await f.rpc('Input.dispatchMouseEvent', { type: 'mouseMoved', ...outside, buttons: 1 });
      await f.rpc('Input.dispatchMouseEvent', { type: 'mouseReleased', ...outside, button: 'left', clickCount: 1 });
      await f.poll(() => f.evaluate(`!!document.querySelector(${JSON.stringify(collectionCard(homeCard, nextName))})`));
      assert.equal(await f.evaluate('!!document.querySelector(".feed-collection,.feed-new")'), false);
      await f.evaluate(`document.querySelector(${JSON.stringify(collectionCard(homeCard, target))}).focus()`);
      await f.pressKey('Enter', 'Enter', 13);
      await f.poll(() => f.evaluate(`document.querySelector('.feed-collection h2')?.textContent===${JSON.stringify(target)}`));
    }
  });
}

test('accepted create after remount keeps newer input and does not navigate', async t => {
  const f = await openFeedFixture(t);
  await compose(f, '原提交');
  const held = f.hold(command => command.type === 'create_feed_collection');
  await f.click('.feed-new form button', '发送');
  await held.arrived;
  await f.click('.feed-new>button', '返回信息流');
  await compose(f, '重开的独立目标');
  held.release();
  await f.poll(async () => await sendLabel(f) === '发送');
  assert.equal(await value(f), '重开的独立目标');
});

test('old remount acknowledgement cannot clear a replacement pending submission', async t => {
  const f = await openFeedFixture(t);
  await compose(f, '第一次提交');
  const first = f.hold(command => command.type === 'create_feed_collection');
  await f.click('.feed-new form button', '发送');
  await first.arrived;
  await f.click('.feed-new>button', '返回信息流');
  await f.click('.feed-workspace button', '新建采集');
  await f.click('.feed-new form button', '重试原提交');
  await f.poll(() => f.evaluate('!!document.querySelector(".feed-collection h2")'));
  await f.click('.feed-collection>header button', '返回信息流');
  await compose(f, '第二次提交');
  const second = f.hold(command => command.type === 'create_feed_collection');
  await f.click('.feed-new form button', '发送');
  await second.arrived;
  const refresh = f.hold(command => command.type === 'list_feed_collections');
  first.release();
  await refresh.arrived;
  assert.equal(await sendLabel(f), '重试原提交');
  assert.equal(await value(f), '第二次提交');
  refresh.release();
  second.release();
  await f.poll(() => f.evaluate('document.querySelector(".feed-collection h2")?.textContent==="第二次提交"'));
  assert.equal((await f.engine.command({ type: 'feed_snapshot' })).feed.snapshot.collections.length, 2);
});

test('a rejected oversized input can be shortened after remount and submitted once', async t => {
  const f = await openFeedFixture(t);
  await compose(f, 'A'.repeat(270000));
  const held = f.hold(command => command.type === 'create_feed_collection');
  await f.click('.feed-new form button', '发送');
  assert.match((await held.arrived).error, /文字超过 256 KiB/);
  await f.click('.feed-new>button', '返回信息流');
  await compose(f, '纠正后的有效目标');
  held.release();
  await f.poll(async () => await sendLabel(f) === '发送');
  assert.equal(await value(f), '纠正后的有效目标');
  await f.click('.feed-new form button', '发送');
  await f.poll(() => f.evaluate('document.querySelector(".feed-collection h2")?.textContent==="纠正后的有效目标"'));
  assert.equal((await f.engine.command({ type: 'feed_snapshot' })).feed.snapshot.collections.length, 1);
});
