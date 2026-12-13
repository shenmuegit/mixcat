import assert from 'node:assert/strict';
import test from 'node:test';
import { openBoarduiReviewFixture } from './boardui-review-electron-fixture.mjs';

test('BoardUI temporal charts preserve the selected dates and the detail calculation', async t => {
  const { evaluate, rpc, click, poll, screenshot } = await openBoarduiReviewFixture(t, 'metric-trends');
  const contents = selector => evaluate(`document.querySelector(${JSON.stringify(selector)})?.innerText ?? ''`);
  const focus = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);
  const hasFocus = selector => poll(() => evaluate(`document.activeElement.matches(${JSON.stringify(selector)})`));
  const date = label => `main [aria-label="按日期读数"] button[aria-label^="${label}"]`;
  const themeSelect = '.review-toolbar select[aria-label="主题"]';
  const details = 'main .review-trend__details';
  const readout = 'main .review-trend__readout';
  const marks = 'main canvas[aria-hidden="true"]';
  const total = () => contents('main output');
  const resize = (width, height, deviceScaleFactor = 1) =>
    rpc('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor, mobile: false });
  const open = async (hash, title) => {
    await evaluate(`location.hash = ${JSON.stringify(hash)}`);
    await poll(() => evaluate(`document.querySelector('main .review-entry-id')?.innerText.startsWith(${JSON.stringify(hash.slice(2, 5))})`));
    await hasFocus('main h1');
    assert.equal(await contents('main h1'), title);
  };
  const key = async (key, windowsVirtualKeyCode) => {
    for (const type of ['keyDown', 'keyUp']) {
      await rpc('Input.dispatchKeyEvent', {
        type, key, code: key, windowsVirtualKeyCode,
        ...(type === 'keyDown' && key === 'Enter' ? { text: '\r' } : {}),
      });
    }
  };
  const capture = async name => {
    await evaluate('Promise.all(document.getAnimations().map(animation => animation.finished.catch(() => {})))');
    await screenshot(`review-${name}.png`);
  };
  const selectDate = selector => focus(date(selector));
  const enterDetails = async () => {
    await key('Enter', 13);
    await hasFocus(`${details} h3`);
    return contents(details);
  };
  const closeDetails = async selector => {
    await key('Escape', 27);
    await hasFocus(selector);
  };
  const choice = name => click('main [role="radiogroup"] label', name);
  const disabled = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).disabled`);
  const withoutMotion = async change => {
    const toggle = '.review-motion-control input';
    await click(toggle);
    await change();
    assert.equal(await evaluate(`getComputedStyle(document.querySelector(${JSON.stringify(marks)})).animationName`), 'none');
    await click(toggle);
  };
  const checkLayout = () => evaluate(`(() => {
    const article = document.querySelector('main .review-trend');
    return article.getBoundingClientRect().right <= innerWidth &&
      article.closest('main').clientWidth === article.closest('main').scrollWidth;
  })()`);
  const ink = (column, slots, zone, color = '--theme-accent') => evaluate(`(() => {
    const plot = document.querySelector(${JSON.stringify(marks)});
    const token = getComputedStyle(plot).getPropertyValue(${JSON.stringify(color)}).trim().slice(1);
    const rgb = [0, 2, 4].map(i => parseInt(token.slice(i, i + 2), 16));
    const mid = Math.floor(plot.width * (${column} + 0.5) / ${slots});
    const pixels = plot.getContext('2d').getImageData(mid - 4, 0, 9, plot.height).data;
    const height = ${JSON.stringify(zone)} === 'baseline' ? plot.height - 6 : 0;
    let count = 0;
    for (let i = height * 9 * 4; i < pixels.length; i += 4) {
      if (pixels[i + 3] > 25 && rgb.every((channel, n) => Math.abs(pixels[i + n] - channel) < 8)) count++;
    }
    return count;
  })()`);

  await rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await resize(1280, 800);

  await t.test('087 displays a measured zero and a missing day separately', async () => {
    await open('#/087/revenue-chart-card', '采集成果趋势');
    await selectDate('2026-11-25');
    assert.match(await contents(readout), /2026-11-25.*本期 0 条/s);
    await key('ArrowRight', 39);
    await hasFocus(date('2026-11-26'));
    assert.match(await contents(readout), /2026-11-26.*本期 无记录.*对照 6 条/s);
    assert(await ink(2, 7, 'baseline'));
    assert.equal(await ink(3, 7, 'plot'), 0);
    await capture('087-collection-results');
    await key('Enter', 13);
    await hasFocus(`${details} h3`);
    assert.match(await contents(details), /2026-11-26.*2026-11-19.*无记录.*6 条/s);
    assert.match(await contents(`${details} tr[aria-current="date"]`), /2026-11-26/);
    assert.match(await contents('main'), /2026-11-23 至 2026-11-29.*Asia\/Shanghai/s);
    await key('Escape', 27);
    await hasFocus(date('2026-11-26'));
    await click('main button', '查看明细');
    assert.match(await contents(`${details} tr[aria-current="date"]`), /2026-11-26/);
    await click('main button', '返回图表');
    await hasFocus('main button[aria-expanded="false"]');
    await withoutMotion(() => selectDate('2026-11-24'));
    assert.match(await contents(readout), /2026-11-24.*本期 6 条/s);
  });

  await t.test('088 recomputes the paired dates, totals and run rows with the rerun rule', async () => {
    await open('#/088/orders-chart-card', '采集执行对比');
    assert.match(await contents('main .review-trend__meta'), /2026-11-23 至 2026-11-29.*2026-11-16 至 2026-11-22.*Asia\/Shanghai/s);
    assert.match(await contents('main .review-trend__paired-totals'), /本周 9 次.*上周 10 次/s);
    await click(date('2026-11-25'));
    assert.match(await contents(readout), /2026-11-25 对比 2026-11-18.*本周 0 次.*上周 2 次/s);
    await key('ArrowRight', 39);
    await hasFocus(date('2026-11-26'));
    assert.match(await contents(readout), /本周 无记录.*上周 2 次/s);
    await selectDate('2026-11-23');
    assert.doesNotMatch(await enterDetails(), /COL-1123-3/);
    await click('main .review-trend__check');
    assert.match(await contents('main .review-trend__paired-totals'), /本周 11 次.*上周 12 次/s);
    assert.match(await contents(details), /2026-11-23.*3 次.*COL-1123-3（重跑）.*2026-11-16.*1 次/s);
    await click('main button', '返回图表');
    await hasFocus(date('2026-11-23'));
    assert.match(await contents(readout), /本周 3 次.*上周 1 次/s);
    await capture('088-execution-comparison');
    await withoutMotion(() => click('main .review-trend__check'));
    assert.match(await contents('main .review-trend__paired-totals'), /本周 9 次.*上周 10 次/s);
  });

  await t.test('100 keeps local calendar buckets and deduplicated IDs consistent when the period changes', async () => {
    await open('#/100/earnings-chart-card', '周期运行柱图');
    assert.equal(await total(), '4 次');
    assert.match(await contents('main .review-trend__meta'), /2026-11-01 至 2026-11-30.*Asia\/Shanghai/s);
    await focus('main input[type="radio"]:checked');
    await key('ArrowLeft', 37);
    assert.equal(await total(), '5 次');
    assert.match(await contents('main .review-trend__meta'), /2026-11-30 至 2026-12-06/);
    await selectDate('2026-11-30');
    await key('ArrowRight', 39);
    await hasFocus(date('2026-12-01'));
    const crossMonth = await enterDetails();
    assert.equal(crossMonth.match(/RUN-615/g)?.length, 1);
    assert.match(crossMonth, /2026-12-01 00:05/);
    await closeDetails(date('2026-12-01'));
    await key('ArrowRight', 39);
    assert.match(await enterDetails(), /2026-12-02.*运行 无记录.*历史缺失/s);
    await closeDetails(date('2026-12-02'));
    await selectDate('2026-12-04');
    assert.match(await contents(readout), /运行 0 次/);
    await focus(themeSelect);
    await key('ArrowDown', 40);
    await poll(() => evaluate('document.documentElement.dataset.theme === "light"'));
    await poll(() => ink(0, 7, 'plot'));
    await selectDate('2026-12-04');
    await capture('100-period-runs');
    await choice('按年');
    assert.equal(await total(), '9 次');
    await selectDate('2026-11-01');
    assert.match(await enterDetails(), /2026-11-01 至 2026-11-30.*运行 4 次.*RUN-614/s);
    assert.equal((await contents(details)).match(/RUN-614/g)?.length, 1);
    await closeDetails(date('2026-11-01'));
    await withoutMotion(() => choice('按月'));
    assert.equal(await total(), '4 次');
  });

  await t.test('101 uses independent medians from completed runs and leaves an unsampled week disconnected', async () => {
    await open('#/101/line-chart-card', '项目运行时长趋势');
    assert.equal(await total(), '4 个样本');
    assert.match(await contents(readout), /执行耗时 7 min.*等待核对 3 min/s);
    await selectDate('2026-11-23');
    assert.doesNotMatch(await enterDetails(), /RUN-L26/);
    await closeDetails(date('2026-11-23'));
    await key('ArrowLeft', 37);
    assert.match(await contents(readout), /执行耗时 0 min.*等待核对 0 min/s);
    await key('ArrowLeft', 37);
    assert.match(await contents(readout), /2026-11-09.*该周无可计算样本/s);
    assert.equal(await ink(1, 4, 'plot'), 0);
    assert.match(await enterDetails(), /该周无可计算样本/);
    await closeDetails(date('2026-11-09'));
    await click('main button', '核对样本');
    assert.match(await contents(details), /RUN-L25.*10 min.*未计入.*RUN-L26.*已取消/s);
    await click('main button', '返回图表');
    await selectDate('2026-11-23');
    await click('main [aria-label="图例"] button', '等待核对');
    assert.doesNotMatch(await contents(readout), /等待核对/);
    assert.equal(await evaluate('document.querySelector(\'main [aria-label="图例"] button:last-child\').ariaPressed'), 'false');
    await click('main [aria-label="图例"] button', '等待核对');
    await choice('12 周');
    assert.equal(await total(), '10 个样本');
    assert.match(await contents('main .review-trend__meta'), /2026-09-07 至 2026-11-29/);
    await resize(880, 576, 1.25);
    assert.equal(await checkLayout(), true);
    assert.equal(await evaluate('devicePixelRatio'), 1.25);
    await resize(390, 900);
    assert.equal(await checkLayout(), true);
    await resize(1280, 800);
    await capture('101-run-duration');
    await withoutMotion(() => choice('4 周'));
    assert.equal(await total(), '4 个样本');
  });

  await t.test('109 retains original start dates, retries and unknown days in both result modes', async () => {
    await open('#/109/area-chart-card', '按运行开始日的任务结果趋势');
    assert.match(await contents('main .review-trend__meta'), /Asia\/Shanghai.*截止 2026-11-29 23:59/s);
    await selectDate('2026-11-24');
    assert.match(await enterDetails(), /RUN-901.*2026-11-24 22:40.*2026-11-25 02:30.*失败/s);
    await closeDetails(date('2026-11-24'));
    await key('ArrowRight', 39);
    assert.match(await contents(readout), /2026-11-25.*成功 2 次.*失败 1 次/s);
    await choice('构成（%）');
    assert.match(await contents(readout), /成功 66\.7%.*失败 33\.3%/s);
    await focus(themeSelect);
    await key('ArrowDown', 40);
    await poll(() => evaluate('document.documentElement.dataset.theme === "violet"'));
    await poll(() => ink(2, 7, 'plot'));
    await selectDate('2026-11-25');
    await capture('109-run-outcomes');
    assert.match(await enterDetails(), /已结束 3 次.*RUN-903.*2026-11-25 09:15.*成功.*RUN-901/s);
    assert.equal(await evaluate(`Array.from(document.querySelectorAll('${details} tbody th')).filter(cell => cell.innerText === 'RUN-901').length`), 0);
    await closeDetails(date('2026-11-25'));
    await selectDate('2026-11-26');
    assert.match(await contents(readout), /无记录/);
    assert.equal(await ink(3, 7, 'plot'), 0);
    await selectDate('2026-11-23');
    assert.match(await contents(readout), /不适用（当天已结束 0 次）/);
    await choice('总量（次）');
    assert.match(await contents(readout), /成功 0 次.*失败 0 次/s);
    await selectDate('2026-11-28');
    assert.match(await enterDetails(), /已结束 1 次.*RUN-907.*截止时未结束/s);
    await closeDetails(date('2026-11-28'));
    await withoutMotion(() => choice('构成（%）'));
    assert.match(await contents(readout), /失败 100%/);
  });

  await t.test('113 counts unique saved results across the month boundary and recovers from a missing week', async () => {
    const previous = 'main button[aria-label="上一周"]';
    const next = 'main button[aria-label="下一周"]';
    await open('#/113/steps-card', '七日已保存成果');
    assert.equal(await total(), '6 件');
    assert.equal(await disabled(next), true);
    assert.match(await contents('main .review-trend__meta'), /2026-11-30 至 2026-12-06.*Asia\/Shanghai/s);
    await selectDate('2026-11-30');
    assert.match(await contents(readout), /已保存 2 件/);
    await key('ArrowRight', 39);
    await hasFocus(date('2026-12-01'));
    assert.match(await enterDetails(), /2026-12-01.*已保存 1 件.*00:08.*SAVE-33/s);
    await closeDetails(date('2026-12-01'));
    await click('main button', '本周明细');
    assert.equal((await contents(details)).match(/SAVE-31/g)?.length, 1);
    assert.match(await contents(details), /2026-12-02\s*0 件.*2026-12-03\s*无记录/s);
    await closeDetails('main button[aria-expanded="false"]');
    await focus(previous);
    await key('Enter', 13);
    assert.equal(await total(), '无记录');
    assert.match(await contents('main .review-trend__meta'), /2026-11-23 至 2026-11-29/);
    assert.equal(await disabled(next), false);
    assert.match(await contents(readout), /无记录/);
    await focus(next);
    await key('Enter', 13);
    await hasFocus(previous);
    assert.equal(await total(), '6 件');
    assert.equal(await disabled(next), true);
    await capture('113-saved-results');

    await resize(390, 900);
    assert.equal(await checkLayout(), true);
    await withoutMotion(() => click(previous));
    await click(next);
    assert.equal(await total(), '6 件');
  });
});
