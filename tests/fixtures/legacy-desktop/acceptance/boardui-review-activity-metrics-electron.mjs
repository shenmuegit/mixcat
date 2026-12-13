import assert from 'node:assert/strict';
import test from 'node:test';
import { openBoarduiReviewFixture } from './boardui-review-electron-fixture.mjs';

test('BoardUI scores, targets and activity dates remain traceable to their fixed readings', async t => {
  const { evaluate, rpc, click, poll, screenshot } = await openBoarduiReviewFixture(t, 'activity-metrics');
  const dialog = 'main dialog[open]';
  const contents = selector => evaluate(`document.querySelector(${JSON.stringify(selector)})?.innerText ?? ''`);
  const focus = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);
  const hasFocus = selector => poll(() => evaluate(`document.activeElement.matches(${JSON.stringify(selector)})`));
  const resize = (width, deviceScaleFactor = 1) => rpc('Emulation.setDeviceMetricsOverride', {
    width, height: 860, deviceScaleFactor, mobile: false,
  });
  const animation = selector => evaluate(`getComputedStyle(document.querySelector(${JSON.stringify(selector)})).animationName`);
  const settled = () => evaluate('Promise.all(document.getAnimations().map(animation => animation.finished.catch(() => {})))');
  const dimensions = selector => evaluate(`(() => {
    const { width, height } = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
    return [width, height];
  })()`);
  const narrowFits = selector => evaluate(`(() => {
    const card = document.querySelector(${JSON.stringify(selector)});
    const main = card.closest('main');
    const scroll = card.querySelector('.review-activity-calendar-scroll');
    return card.getBoundingClientRect().right <= innerWidth && main.scrollWidth === main.clientWidth
      && (!scroll || scroll.scrollWidth === scroll.clientWidth);
  })()`);
  const effects = () => evaluate(`({
    resources: performance.getEntriesByType('resource').map(entry => entry.name),
    local: Object.entries(localStorage), session: Object.entries(sessionStorage),
  })`);

  async function key(key, windowsVirtualKeyCode) {
    for (const type of ['keyDown', 'keyUp']) {
      await rpc('Input.dispatchKeyEvent', {
        type, key, code: key, windowsVirtualKeyCode,
        ...(type === 'keyDown' && key === 'Enter' ? { text: '\r' } : {}),
      });
    }
  }

  async function choose(selector, value) {
    await evaluate(`(() => {
      const control = document.querySelector(${JSON.stringify(selector)});
      control.value = ${JSON.stringify(value)};
      control.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
  }

  async function closeDetails(trigger) {
    await key('Escape', 27);
    await hasFocus(trigger);
    assert.equal(await contents(dialog), '');
  }

  async function setTheme(theme) {
    await choose('.review-toolbar select[aria-label="主题"]', theme);
    await poll(() => evaluate(`document.documentElement.dataset.theme === '${theme}'`));
  }

  async function accessibleName(selector) {
    const { result } = await rpc('Runtime.evaluate', { expression: `document.querySelector(${JSON.stringify(selector)})` });
    const { nodes } = await rpc('Accessibility.getPartialAXTree', { objectId: result.objectId, fetchRelatives: false });
    await rpc('Runtime.releaseObject', { objectId: result.objectId });
    return nodes[0].name?.value;
  }

  async function openCase(hash, title) {
    await evaluate(`location.hash = ${JSON.stringify(hash)}`);
    await poll(() => evaluate(`document.querySelector('main .review-entry-id')?.innerText.startsWith(${JSON.stringify(hash.slice(2, 5))})`));
    await hasFocus('main h1');
    assert.equal(await contents('main h1'), title);
  }

  await rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await resize(1280);
  await poll(() => evaluate("document.documentElement.dataset.reducedMotion === 'false'"));
  const before = await effects();

  await t.test('114 separates an 80-point check from a missing component', async () => {
    const card = 'main article[aria-label="检查得分"]';
    const total = `${card} output[aria-label="检查总分"]`;
    const checks = `${card} [aria-label="检查分项"] button`;
    const formulas = `${card} > button`;
    const presets = 'main label:has(> select) select';
    await openCase('#/114/sleep-score-card', '固定规则检查分解');
    assert.equal(await contents(total), '80 分');
    assert.match(await contents(card), /交付文件.*4 \/ 5 项.*40 分.*格式校验.*3 \/ 3 项.*30 分.*复核清单.*2 \/ 4 项.*10 分/s);
    assert.deepEqual(await dimensions(card), [360, 304]);
    assert.equal((await dimensions(`${card} .review-activity-score-dial`))[0], 144);
    assert.equal((await dimensions(`${checks}:first-child`))[1], 32);
    await screenshot('review-114-rule-score.png');

    await focus(presets);
    await key('Tab', 9);
    await hasFocus(`${checks}:first-child`);
    await key('Enter', 13);
    await hasFocus(`${dialog} h2`);
    assert.match(await contents(dialog), /4 ÷ 5 × 50 = 40 分.*截图索引.*CHECK-FILES-5.*未通过/s);
    await closeDetails(`${checks}:first-child`);

    await click(formulas, '查看计算规则');
    assert.match(await contents(dialog), /交付文件 50 分、格式校验 30 分、复核清单 20 分.*3 ÷ 3 × 30 = 30 分.*2 ÷ 4 × 20 = 10 分.*总分 80 \/ 100/s);
    assert.equal(await animation(`${dialog} .review-activity-detail`), 'review-activity-enter');
    await closeDetails(formulas);

    for (const [value, row, weight] of [['files', 1, 50], ['format', 2, 30], ['review', 3, 20]]) {
      await choose(presets, value);
      assert.equal(await contents(total), '数据不足');
      assert.match(await contents(`${checks}:nth-child(${row})`), /无原始记录.*缺项/s);
      await click(`${checks}:nth-child(${row})`);
      assert.match(await contents(dialog), new RegExp(`缺少这一分项.*权重 ${weight} 分`, 's'));
      await closeDetails(`${checks}:nth-child(${row})`);
    }
    await click(`${checks}:first-child`);
    assert.match(await contents(dialog), /4 ÷ 5 × 50 = 40 分/);
    await closeDetails(`${checks}:first-child`);
    await resize(320, 1.25);
    assert(await narrowFits(card));
    await click('.review-motion-control input');
    await click(formulas);
    assert.equal(await animation(`${dialog} .review-activity-detail`), 'none');
    await closeDetails(formulas);
    await setTheme('violet');
    await screenshot('review-114-rule-score-missing-320.png');
    await setTheme('dark');
    await click('.review-motion-control input');
    await resize(1280);
  });

  await t.test('115 shows the actual 125 percent reading above the target', async () => {
    const card = 'main article[aria-label="目标完成情况"]';
    const reviewGoal = `${card} [aria-label="项目目标"] button:first-child`;
    const fileGoal = `${card} [aria-label="项目目标"] button:last-child`;
    const reviewRing = `${card} .review-activity-goal-arc[data-metric="reviews"]`;
    const dates = 'main label:has(> select) select';
    const ringFill = () => evaluate(`getComputedStyle(document.querySelector(${JSON.stringify(reviewRing)})).getPropertyValue('--activity-progress').trim()`);
    await openCase('#/115/activity-rings-card', '多目标完成环');
    assert.match(await contents(reviewGoal), /10\s*\/\s*8 次.*125%.*超目标/s);
    assert.equal(await ringFill(), '100%');
    assert.deepEqual(await dimensions(card), [352, 268]);
    assert.deepEqual(await dimensions(reviewRing), [148, 148]);
    await screenshot('review-115-goal-rings-over.png');
    await focus(dates);
    await key('Tab', 9);
    await hasFocus(reviewGoal);
    await key('Enter', 13);
    await hasFocus(`${dialog} h2`);
    assert.match(await contents(dialog), /人工核对 · 目标来源.*10 \/ 8 次.*125%.*10 ÷ 8 × 100% = 125%/s);
    assert.match(await contents(dialog), /REVIEW-DAY-20261130.*10 次.*GOAL-REVIEWS-20261130.*8 次/s);
    await screenshot('review-115-goal-rings-sources.png');
    await closeDetails(reviewGoal);
    await click(fileGoal);
    assert.match(await contents(dialog), /DELIVERY-DAY-20261130.*3 件.*GOAL-FILES-20261130.*4 件/s);
    await closeDetails(fileGoal);

    await choose(dates, '2026-11-28');
    assert.match(await contents(reviewGoal), /0 \/ 8 次.*0%/s);
    assert.equal(await ringFill(), '0%');
    await choose(dates, '2026-11-29');
    assert.match(await contents(reviewGoal), /8 \/ 8 次.*100%/s);
    assert.doesNotMatch(await contents(reviewGoal), /超目标/);
    assert.equal(await ringFill(), '100%');
    assert.equal(await animation(`${card} .review-activity-rings`), 'review-activity-enter');

    await click('.review-motion-control input');
    await choose(dates, '2026-12-01');
    assert.match(await contents(reviewGoal), /5 次.*未设置目标/s);
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(reviewRing)}) === null`), true);
    assert.equal(await animation(`${card} .review-activity-rings`), 'none');
    await click(reviewGoal);
    assert.match(await contents(dialog), /5 次.*未设置目标.*REVIEW-DAY-20261201.*5 次/s);
    assert.doesNotMatch(await contents(dialog), /÷|GOAL-REVIEWS-20261201/);
    await closeDetails(reviewGoal);
    await resize(320, 1.25);
    assert(await narrowFits(card));
    await setTheme('light');
    await screenshot('review-115-goal-rings-no-limit-320.png');
    await setTheme('dark');
    await click('.review-motion-control input');
    await resize(1280);
  });

  await t.test('116 reads a known peak in the cross-month calendar', async () => {
    const card = 'main article[aria-label="采集活动日期"]';
    const grid = `${card} [role="grid"]`;
    const date = value => `${grid} button[aria-label^="${value}，"]`;
    const readout = `${card} [aria-label="选中日期"]`;
    const month = `${card} > header h2`;
    const details = `${card} footer button`;
    await openCase('#/116/most-active-days-card', '跨月活跃日期');
    assert.match(await contents(readout), /11 月 30 日.*6 次.*并列最多/s);
    assert.equal(await contents(month), '2026 年 11 月');
    assert.equal(await accessibleName(month), '2026 年 11 月');
    assert.deepEqual(await dimensions(card), [372, 352]);
    assert((await dimensions(date('2026-11-30'))).every(dimension => dimension >= 32));
    assert.equal(await evaluate(`document.querySelectorAll(${JSON.stringify(`${grid} button[tabindex="0"]`)}).length`), 1);
    assert.equal(await contents(`${date('2026-11-30')} [data-peak]`), await contents(`${date('2026-12-01')} [data-peak]`));
    await screenshot('review-116-cross-month-activity.png');
    await click(details, '查看该日');
    assert.match(await contents(dialog), /11 月 30 日.*Asia\/Shanghai.*6 次.*00:05 GMT\+8.*RUN-1130-1/s);
    const recordIds = () => evaluate(`[...document.querySelectorAll('${dialog} li code')].map(item => item.textContent)`);
    assert.deepEqual(await recordIds(), ['RUN-1130-1', 'RUN-1130-2', 'RUN-1130-3', 'RUN-1130-4', 'RUN-1130-5', 'RUN-1130-6']);
    await closeDetails(details);

    await evaluate("document.querySelector('.review-activity-calendar-scroll').scrollTop = 1000");
    await poll(async () => await contents(month) === '2026 年 12 月');
    assert.match(await contents(readout), /11 月 30 日.*6 次/s);
    await focus(date('2026-11-30'));
    await key('PageDown', 34);
    await hasFocus(date('2026-12-30'));
    assert.equal(await contents(month), '2026 年 12 月');
    assert.match(await contents(readout), /11 月 30 日/);
    await key('PageUp', 33);
    await hasFocus(date('2026-11-30'));
    assert.equal(await contents(month), '2026 年 11 月');
    await key('ArrowRight', 39);
    await hasFocus(date('2026-12-01'));
    assert.equal(await contents(month), '2026 年 12 月');
    assert.equal(await accessibleName(month), '2026 年 12 月');
    await key('Enter', 13);
    assert.match(await contents(readout), /12 月 1 日.*6 次.*并列最多/s);
    assert.equal(await animation(`${readout} > div`), 'review-activity-enter');
    await key('ArrowUp', 38);
    await hasFocus(date('2026-11-24'));
    assert.equal(await contents(month), '2026 年 11 月');
    assert.match(await contents(readout), /12 月 1 日/);

    await focus(date('2026-11-28'));
    await key('Enter', 13);
    assert.match(await contents(readout), /11 月 28 日.*0 次/s);
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(`${date('2026-11-28')} .review-activity-day-ring`)}).style.getPropertyValue('--activity-progress')`), '0%');
    await click(details);
    assert.match(await contents(dialog), /0 次.*没有启动采集/s);
    await closeDetails(details);

    await resize(320, 1.25);
    assert(await narrowFits(card));
    await click('.review-motion-control input');
    await focus(date('2026-12-02'));
    await key('Enter', 13);
    assert.equal(await contents(month), '2026 年 12 月');
    assert.match(await contents(readout), /12 月 2 日.*记录缺失/s);
    assert.equal(await animation(`${readout} > div`), 'none');
    await screenshot('review-116-cross-month-missing-320.png');
    await click(details);
    assert.match(await contents(dialog), /记录缺失.*缺少采集运行记录/s);
    assert.deepEqual(await recordIds(), []);
    await closeDetails(details);

    await focus(date('2026-12-03'));
    await key('Enter', 13);
    assert.match(await contents(readout), /12 月 3 日.*未设置目标/s);
    await click(details);
    await click(`${dialog} a[href="#/115/activity-rings-card"]`);
    await hasFocus('main h1');
    assert.equal(await contents('main h1'), '多目标完成环');
    assert.match(await contents('main article[aria-label="目标完成情况"]'), /2026 年 12 月 3 日.*采集运行.*未设置目标/s);
    const linkedRun = 'main article[aria-label="目标完成情况"] button[data-metric="runs"]';
    await click(linkedRun);
    assert.match(await contents(dialog), /RUN-DAY-20261203.*1 次.*RUN-1203-1/s);
    assert.doesNotMatch(await contents(dialog), /GOAL-RUNS-20261203/);
    await closeDetails(linkedRun);
    await click('.review-motion-control input');
  });
  await settled();
  assert.deepEqual(await effects(), before);
});
