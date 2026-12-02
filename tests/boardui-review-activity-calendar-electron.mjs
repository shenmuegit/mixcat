import assert from 'node:assert/strict';
import test from 'node:test';
import { openBoarduiReviewFixture } from './boardui-review-electron-fixture.mjs';

test('099 reviews collection activity by local date, original schedule and run history', async t => {
  const { evaluate, rpc, click, poll, screenshot } = await openBoarduiReviewFixture(t, 'activity-calendar');

  const resize = (width, height) => rpc('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor: 1, mobile: false,
  });
  async function key(key, windowsVirtualKeyCode) {
    for (const type of ['keyDown', 'keyUp']) {
      await rpc('Input.dispatchKeyEvent', {
        type, key, code: key, windowsVirtualKeyCode,
        ...(type === 'keyDown' && key === 'Enter' ? { text: '\r' } : {}),
      });
    }
  }
  const grid = 'main [role="grid"]';
  const dialog = 'main dialog[open]';
  const dayPanel = 'main [aria-label="当天采集活动"]';
  const filter = 'main select[aria-label="计划与运行筛选"]';
  const day = date => `${grid} button[aria-label="${date}"]`;
  const cell = date => `${grid} [role="gridcell"]:has(button[aria-label="${date}"])`;
  const contents = selector => evaluate(`document.querySelector(${JSON.stringify(selector)})?.innerText ?? ''`);
  const focus = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);
  const hasFocus = selector => poll(() => evaluate(`document.activeElement.matches(${JSON.stringify(selector)})`));
  const visible = selector => evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)})?.getClientRects().length)`);
  const animationSettled = () => evaluate(`Promise.all(document.getAnimations().map(animation => animation.finished.catch(() => {})))`);
  const effects = () => evaluate(`({
    resources: performance.getEntriesByType('resource').map(entry => entry.name),
    local: Object.entries(localStorage), session: Object.entries(sessionStorage),
  })`);
  const march8 = '2026-03-08';
  const today = () => click('main button', '今天');
  const detailDuration = () => evaluate(`document.querySelector(${JSON.stringify(dialog)})?.getAnimations({ subtree: true })[0]?.effect.getTiming().duration ?? 0`);
  const closeWithEscape = async trigger => {
    await key('Escape', 27);
    await hasFocus(trigger);
    assert.equal(await visible(dialog), false);
  };

  await resize(1280, 860);
  await rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await evaluate("location.hash = '#/099/calendar'");
  await poll(() => evaluate("document.activeElement === document.querySelector('main h1')"));
  assert.equal(await contents('main h1'), '采集排期月历');
  assert.match(await contents('main'), /America\/New_York/);
  const originalEffects = await effects();
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(day(march8))})?.getAttribute('aria-current')`), 'date');
  assert.match(await contents(cell('2026-03-07')), /周末资讯/);
  assert.doesNotMatch(await contents(cell(march8)), /周末资讯/);
  assert.match(await contents(cell(march8)), /跨时区巡检.*竞品动态.*另有 1 条/s);
  const layout = await evaluate(`(() => {
    const table = document.querySelector(${JSON.stringify(grid)});
    const cell = document.querySelector(${JSON.stringify(cell(march8))});
    const clipped = [...table.tBodies[0].querySelectorAll('button')].filter(button => {
      const { left, top, right, bottom, width, height } = button.getBoundingClientRect();
      const points = [[left + 6, top + 6], [left + width / 2, top + height / 2], [right - 6, bottom - 6]];
      return width < 24 || height < 24 || points.some(([x, y]) => !button.contains(document.elementFromPoint(x, y)));
    }).map(button => button.getAttribute('aria-label'));
    return {
      columns: [...table.tHead.rows[0].cells].map(header => header.getBoundingClientRect().width),
      headerHeight: table.tHead.getBoundingClientRect().height,
      weeks: [...table.tBodies[0].rows].map(row => row.getBoundingClientRect().height),
      chips: [...cell.querySelectorAll('button[aria-haspopup="dialog"]:not([aria-label*="另有"])')]
        .map(button => button.getBoundingClientRect().height),
      clipped,
    };
  })()`);
  assert.equal(layout.columns.length, 7);
  assert(layout.columns.every(width => width >= 80 && Math.abs(width - layout.columns[0]) < 1));
  assert.equal(layout.headerHeight, 32);
  assert(layout.weeks.every(height => height >= 76));
  assert.deepEqual(layout.chips, [24, 24]);
  assert.match(await contents(cell('2026-02-28')), /28\s*周末资讯/);
  await today();
  await animationSettled();
  await screenshot('review-099-activity-calendar-wide.png');
  assert.deepEqual(layout.clipped, [], 'every date and activity action must have an unobstructed target in the wide calendar');

  await click('main button[aria-label="上月"]');
  await poll(() => evaluate(`document.querySelector(${JSON.stringify(grid)})?.ariaLabel.includes('2 月')`));
  assert.equal(await evaluate(`getComputedStyle(document.querySelector(${JSON.stringify(grid)})).animationDuration`), '0.16s');
  await click('main button[aria-label="下月"]');
  await poll(() => evaluate(`document.querySelector(${JSON.stringify(grid)})?.ariaLabel.includes('3 月')`));
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(cell(march8))}).ariaSelected`), 'true');
  assert.equal(await evaluate(`document.querySelectorAll(${JSON.stringify(`${grid} button[tabindex="0"]`)}).length`), 1);

  await focus(day(march8));
  await key('ArrowUp', 38);
  await hasFocus(day('2026-03-01'));
  await key('ArrowLeft', 37);
  await hasFocus(day('2026-02-28'));
  await key('ArrowRight', 39);
  await hasFocus(day('2026-03-01'));
  await today();
  await focus(day(march8));
  await key('ArrowLeft', 37);
  await hasFocus(day('2026-03-07'));
  await key('Enter', 13);
  await hasFocus(`${dialog} h2`);
  assert.match(await contents(dialog), /2026 年 3 月 7 日.*21:30.*周末资讯/s);
  await click(`${dialog} button`, '周末资讯');
  assert.match(await contents(dialog), /2026-03-07 21:30 GMT-5.*Asia\/Shanghai.*2026-03-08 10:30:00\.000 GMT\+8/s);
  await closeWithEscape(day('2026-03-07'));
  assert.equal(await evaluate(`getComputedStyle(document.querySelector(${JSON.stringify(day('2026-03-07'))})).textDecorationLine`), 'underline');

  const dstPlan = `${cell(march8)} button[aria-label^="跨时区巡检"]`;
  await click(dstPlan);
  await hasFocus(`${dialog} h2`);
  assert.equal(await detailDuration(), 150);
  assert.match(await contents(dialog), /2026-03-08 03:15 GMT-4.*2026-03-08T07:15:00Z/s);
  await closeWithEscape(dstPlan);

  const more = `${cell(march8)} button[aria-label*="另有"]`;
  await click(more);
  assert.match(await contents(dialog), /03:15.*跨时区巡检.*04:24.*竞品动态.*09:30.*行业简报/s);
  await click(`${dialog} button`, '竞品动态');
  assert.match(await contents(dialog), /运行失败.*America\/Los_Angeles.*2026-03-08 00:24:42\.719 GMT-8.*2026-03-08T08:24:42\.719Z.*采集来源连接超时/s);
  await animationSettled();
  await screenshot('review-099-activity-calendar-detail.png');
  await click(`${dialog} button`, '查看采集');
  await hasFocus(`${dialog} h2`);
  assert.match(await contents(dialog), /竞品动态 · 采集详情.*查阅竞品发布日志.*每日 00:24.*America\/Los_Angeles.*最近运行.*运行失败/s);
  await animationSettled();
  await screenshot('review-099-activity-calendar-source.png');
  await click(`${dialog} button`, '返回活动');
  assert.match(await contents(dialog), /失败原因/);
  await closeWithEscape(more);

  await focus(filter);
  await key('ArrowDown', 40);
  assert.match(await contents(cell(march8)), /跨时区巡检/);
  assert.doesNotMatch(await contents(cell(march8)), /竞品动态|行业简报|另有/);
  await key('ArrowDown', 40);
  assert.match(await contents(cell(march8)), /竞品动态.*行业简报/s);
  assert.doesNotMatch(await contents(cell(march8)), /跨时区巡检/);
  await key('Home', 36);
  assert.match(await contents(cell(march8)), /跨时区巡检.*竞品动态.*另有 1 条/s);

  await resize(320, 960);
  await poll(() => visible(dayPanel));
  assert.equal(await visible(dstPlan), false);
  assert.match(await contents(dayPanel), /2026 年 3 月 8 日.*跨时区巡检.*竞品动态.*行业简报/s);
  assert(await evaluate(`(() => {
    const table = document.querySelector(${JSON.stringify(grid)});
    const main = table.closest('main');
    return main.scrollWidth === main.clientWidth && table.getBoundingClientRect().right <= innerWidth;
  })()`));
  await today();
  await evaluate("document.querySelector('main').scrollTop = 0");
  await screenshot('review-099-activity-calendar-narrow.png');
  await click(`${dayPanel} button`, '跨时区巡检');
  assert.match(await contents(dialog), /2026-03-08 03:15 GMT-4.*2026-03-08T07:15:00Z/s);
  await closeWithEscape(`${dayPanel} button:has([data-activity-status="planned"])`);
  await focus(day(march8));
  await key('ArrowRight', 39);
  await hasFocus(day('2026-03-09'));
  await key('Enter', 13);
  await hasFocus(`${dayPanel} h3`);
  assert.match(await contents(dayPanel), /3 月 9 日.*当天没有符合筛选条件的采集活动/s);
  await key('Escape', 27);
  await hasFocus(day('2026-03-09'));
  await today();
  await click(`${dayPanel} button`, '竞品动态');
  assert.match(await contents(dialog), /失败原因/);
  await closeWithEscape(`${dayPanel} button:has([data-activity-status="failed"])`);

  await click('.review-motion-control input');
  await click('main button[aria-label="下月"]');
  assert.equal(await evaluate(`getComputedStyle(document.querySelector(${JSON.stringify(grid)})).animationName`), 'none');
  await today();
  await click(`${dayPanel} button`, '竞品动态');
  assert.equal(await detailDuration(), 0);
  await click(`${dialog} button[aria-label="关闭详情"]`);
  await hasFocus(`${dayPanel} button:has([data-activity-status="failed"])`);
  assert.equal(await evaluate('location.hash'), '#/099/calendar');
  assert.deepEqual(await effects(), originalEffects);
});
