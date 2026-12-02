import assert from 'node:assert/strict';
import test from 'node:test';
import { openBoarduiReviewFixture } from './boardui-review-electron-fixture.mjs';

async function openMetricCase(t, prefix, hash, title) {
  const fixture = await openBoarduiReviewFixture(t, prefix);
  const { evaluate, rpc, poll } = fixture;
  const resize = (width, height = 860) => rpc('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor: 1, mobile: false,
  });
  await resize(1280);
  await rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await evaluate(`location.hash = ${JSON.stringify(hash)}`);
  await poll(() => evaluate(`document.querySelector('.review-catalogue [aria-current="page"]')?.hash === ${JSON.stringify(hash)}`));
  assert.equal(await evaluate("document.querySelector('main h1')?.textContent"), title);
  const text = selector => evaluate(`document.querySelector(${JSON.stringify(selector)})?.innerText ?? ''`);
  const focus = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);
  const hasFocus = selector => poll(() => evaluate(`document.activeElement.matches(${JSON.stringify(selector)})`));
  const key = async (key, windowsVirtualKeyCode) => {
    for (const type of ['keyDown', 'keyUp']) {
      await rpc('Input.dispatchKeyEvent', {
        type, key, code: key, windowsVirtualKeyCode,
        ...(type === 'keyDown' && key === 'Enter' ? { text: '\r' } : {}),
      });
    }
  };
  const detail = 'main dialog[open]';
  const closeDetail = async trigger => {
    await key('Escape', 27);
    await hasFocus(trigger);
    assert.equal(await text(detail), '');
  };
  const capture = async name => {
    await evaluate('Promise.all(document.getAnimations().map(animation => animation.finished.catch(() => {})))');
    await fixture.screenshot(name);
  };
  await evaluate(`(() => {
    globalThis.metricAnimations = [];
    document.addEventListener('animationstart', event => {
      if (event.target.closest('.review-matrix-case')) {
        metricAnimations.push(parseFloat(getComputedStyle(event.target).animationDuration) * 1000);
      }
    });
  })()`);
  const expectMotion = async (duration, layers, change) => {
    await evaluate('metricAnimations.length = 0');
    await change();
    await poll(() => evaluate(`metricAnimations.length >= ${layers}`));
    assert.deepEqual(await evaluate('metricAnimations'), Array(layers).fill(duration));
  };
  const effects = () => evaluate(`({
    resources: performance.getEntriesByType('resource').map(entry => entry.name),
    local: Object.entries(localStorage), session: Object.entries(sessionStorage),
  })`);
  const originalEffects = await effects();
  const assertIsolated = async () => {
    assert.equal(await evaluate('location.hash'), hash);
    assert.deepEqual(await effects(), originalEffects);
  };
  const reduceMotion = () => fixture.click('.review-motion-control input');
  const hasPageOverflow = () => evaluate("document.querySelector('main').scrollWidth > document.querySelector('main').clientWidth");
  const dimensions = selector => evaluate(`(() => {
    const { width, height } = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
    return [width, height];
  })()`);
  return { ...fixture, resize, text, focus, hasFocus, key, detail, closeDetail, capture, expectMotion,
    dimensions, assertIsolated, reduceMotion, hasPageOverflow };
}

test('102 counts distinct run IDs on their local start date and agrees with the value table', async t => {
  const ui = await openMetricCase(t, 'annual-runs', '#/102/contributions-card', '年度采集运行日历');
  const grid = 'main [role="grid"][aria-label="年度运行日历"]';
  const day = date => `${grid} button[aria-label^="${date}，"]`;
  const year = 'main select[aria-label="年份"]';
  const type = 'main select[aria-label="运行类型"]';
  const table = 'main table[aria-label="年度运行数值表"]';
  const tableDay = date => `${table} button[aria-label="${date}"]`;
  const before = '2026-03-07';
  const after = '2026-03-08';
  assert.match(await ui.text('main'), /本年运行.*America\/New_York/s);
  assert.equal(await ui.evaluate(`document.querySelector('${grid}')?.ariaColCount`), '53');
  assert.equal(await ui.evaluate(`document.querySelectorAll('${grid} button[tabindex="0"]').length`), 1);
  assert.deepEqual(await ui.dimensions(day(before)), [12, 12]);
  await ui.capture('review-102-annual-runs.png');

  await ui.focus(day(before));
  await ui.key('Enter', 13);
  await ui.hasFocus(`${ui.detail} h2`);
  assert.match(await ui.text(ui.detail), /1 次.*23:59 GMT-5.*annual-2359/s);
  assert.equal((await ui.text(ui.detail)).match(/annual-2359/g).length, 1);
  await ui.capture('review-102-annual-runs-midnight.png');
  await ui.closeDetail(day(before));
  await ui.key('ArrowDown', 40);
  await ui.hasFocus(day(after));
  await ui.key('Enter', 13);
  assert.match(await ui.text(ui.detail), /1 次.*00:01 GMT-5.*annual-0001/s);
  await ui.closeDetail(day(after));
  await ui.key('ArrowDown', 40);
  await ui.hasFocus(day(after));
  await ui.focus(day('2026-03-09'));
  await ui.key('ArrowUp', 38);
  await ui.hasFocus(day('2026-03-09'));

  await ui.click('main button', '数值表');
  assert.match(await ui.text(`${table} tr:has(button[aria-label="${after}"])`), /1 次/);
  await ui.click(tableDay(after));
  assert.match(await ui.text(ui.detail), /annual-0001/);
  await ui.closeDetail(tableDay(after));
  const missing = '2026-03-09';
  assert.match(await ui.text(`${table} tr:has(button[aria-label="${missing}"])`), /记录缺失/);
  await ui.click(tableDay(missing));
  assert.match(await ui.text(ui.detail), /记录缺失/);
  assert.equal(await ui.evaluate(`document.querySelectorAll('${ui.detail} .review-matrix-run-list li').length`), 0);
  await ui.closeDetail(tableDay(missing));
  const totalInTable = await ui.evaluate(`Array.from(document.querySelectorAll('${table} td'))
    .reduce((sum, cell) => sum + (Number.parseInt(cell.textContent, 10) || 0), 0)`);
  assert.equal(totalInTable, 90);
  assert.equal(await ui.text('.review-matrix-annual-total'), `${totalInTable} 次已知运行`);
  await ui.click('main button', '隐藏数值表');

  await ui.focus(type);
  await ui.expectMotion(160, 2, () => ui.key('ArrowDown', 40));
  await ui.click(day(after));
  assert.match(await ui.text(ui.detail), /0 次/);
  await ui.closeDetail(day(after));
  await ui.reduceMotion();
  await ui.focus(year);
  await ui.key('ArrowUp', 38);
  await ui.poll(() => ui.evaluate(`Boolean(document.querySelector('${day('2025-03-07')}'))`));
  assert.equal(await ui.evaluate("document.querySelector('main').getAnimations({ subtree: true }).length"), 0);
  await ui.resize(390, 950);
  assert.equal(await ui.hasPageOverflow(), false);
  await ui.assertIsolated();
});

test('110 keeps independent axes and a sample-weighted mean across paired weekly plots', async t => {
  const ui = await openMetricCase(t, 'combo-runs', '#/110/combo-chart-card', '次数和时长双轴');
  const wide = 'main [role="group"][aria-label="次数和时长双轴"]';
  const count = 'main [role="group"][aria-label="每周运行次数"]';
  const duration = 'main [role="group"][aria-label="每周平均时长"]';
  const range = 'main select[aria-label="范围"]';
  const week = (plot, start) => `${plot} button[aria-label^="${start}，"]`;
  const first = '2026-04-06';
  const next = '2026-04-13';
  const summary = 'main [aria-label="范围汇总"]';
  assert.match(await ui.text(summary), /运行总次数\s*8 次.*总体平均时长\s*5\.4 min.*5 个完整样本/s);
  assert.deepEqual(await ui.dimensions('.review-matrix-combo .review-matrix-card'), [640, 344]);
  assert.equal((await ui.dimensions(wide))[1], 192);
  assert.equal(await ui.evaluate(`document.querySelector('${wide}')?.contains(document.querySelector('${week(wide, first)}'))`), true);
  await ui.capture('review-110-combo-runs.png');

  await ui.focus(week(wide, first));
  await ui.key('ArrowRight', 39);
  await ui.hasFocus(week(wide, next));
  await ui.key('Enter', 13);
  assert.match(await ui.text(ui.detail), /4 次.*8 min.*3 个完整样本/s);
  await ui.closeDetail(week(wide, next));
  await ui.focus(range);
  await ui.expectMotion(160, 2, () => ui.key('ArrowDown', 40));
  await ui.key('ArrowUp', 38);

  await ui.resize(390, 950);
  await ui.poll(() => ui.evaluate(`Boolean(document.querySelector('${count}'))`));
  assert.equal(await ui.hasPageOverflow(), false);
  await ui.focus(week(duration, next));
  await ui.key('ArrowLeft', 37);
  await ui.hasFocus(week(duration, first));
  assert.equal(await ui.evaluate(`document.querySelector('${week(count, first)}')?.ariaCurrent`), 'true');
  await ui.key('Enter', 13);
  assert.match(await ui.text(ui.detail), /4 次.*1\.5 min.*2 个完整样本/s);
  assert.match(await ui.text(ui.detail), /combo-03.*耗时缺失.*combo-04.*运行失败/s);
  await ui.closeDetail(week(duration, first));
  await ui.evaluate("document.querySelector('main').scrollTop = 0");
  await ui.capture('review-110-combo-runs-narrow.png');

  await ui.reduceMotion();
  await ui.focus(range);
  await ui.key('ArrowDown', 40);
  await ui.click(week(count, '2026-03-30'));
  assert.match(await ui.text(ui.detail), /1 次.*无有效时长/);
  await ui.closeDetail(week(count, '2026-03-30'));
  assert.match(await ui.text(summary), /9 次.*5\.4 min/s);
  assert.equal(await ui.evaluate("document.querySelector('main').getAnimations({ subtree: true }).length"), 0);
  await ui.assertIsolated();
});

test('111 traverses by time and ID, reaches overlapping runs, and keeps zero and the extreme on scale', async t => {
  const ui = await openMetricCase(t, 'scatter-runs', '#/111/scatter-chart-card', '运行输入量诊断散点');
  const plot = 'main [role="group"][aria-label="输入 token 与运行耗时"]';
  const point = id => `${plot} button[aria-label^="${id}，"]`;
  const table = 'main table[aria-label="运行输入量记录表"]';
  const rowLink = id => `${table} button[aria-label="${id}"]`;
  assert.equal(await ui.evaluate(`document.querySelectorAll('${plot} button').length`), 4);
  assert.match(await ui.text('main'), /有效样本 4.*1 处重合.*排除 1 条/s);
  assert.deepEqual(await ui.dimensions('.review-matrix-scatter .review-matrix-card'), [552, 316]);
  assert.match(await ui.text(plot), /120,000/);
  await ui.capture('review-111-scatter-runs.png');

  await ui.focus(point('scatter-zero'));
  await ui.key('ArrowRight', 39);
  await ui.hasFocus(point('scatter-alpha'));
  await ui.key('Enter', 13);
  assert.match(await ui.text(ui.detail), /scatter-alpha.*12,000 token.*6 s/s);
  await ui.closeDetail(point('scatter-alpha'));
  await ui.key('ArrowRight', 39);
  await ui.hasFocus(point('scatter-beta'));
  assert.deepEqual(await ui.evaluate(`['scatter-alpha', 'scatter-beta'].map(id => {
    const { x, y } = document.querySelector('${plot} button[aria-label^="' + id + '，"]').getBoundingClientRect();
    return { x, y };
  }).map(({x, y}, _, coordinates) => [x - coordinates[0].x, y - coordinates[0].y])`), [[0, 0], [0, 0]]);
  await ui.key('ArrowRight', 39);
  await ui.hasFocus(point('scatter-extreme'));
  await ui.key('Enter', 13);
  assert.match(await ui.text(ui.detail), /scatter-extreme.*120,000 token.*96 s/s);
  await ui.closeDetail(point('scatter-extreme'));

  await ui.click('main button', '显示记录表');
  await ui.click(rowLink('scatter-beta'));
  assert.match(await ui.text(ui.detail), /scatter-beta.*12,000 token.*6 s/s);
  await ui.capture('review-111-scatter-runs-record.png');
  await ui.closeDetail(rowLink('scatter-beta'));
  assert.match(await ui.text(`${table} tr:has(button[aria-label="scatter-missing"])`), /缺少输入 token/);
  await ui.click(rowLink('scatter-missing'));
  assert.match(await ui.text(ui.detail), /缺少输入 token.*18 s/s);
  await ui.closeDetail(rowLink('scatter-missing'));
  await ui.focus('main select[aria-label="范围"]');
  await ui.expectMotion(150, 2, () => ui.key('ArrowDown', 40));
  await ui.reduceMotion();
  await ui.focus('main select[aria-label="范围"]');
  await ui.key('ArrowUp', 38);
  assert.equal(await ui.evaluate("document.querySelector('main').getAnimations({ subtree: true }).length"), 0);
  await ui.resize(390, 950);
  assert.equal(await ui.hasPageOverflow(), false);
  await ui.assertIsolated();
});

test('112 distinguishes duplicate node names, zeros, missing coverage, and the repeated local hour', async t => {
  const ui = await openMetricCase(t, 'hourly-runs', '#/112/heatmap-chart-card', '节点×小时运行热图');
  const grid = 'main [role="grid"][aria-label="节点运行时段"]';
  const table = 'main table[aria-label="节点运行时段数值表"]';
  const slot = (node, start) => `${grid} button[aria-label^="采集整理 ${node}，${start}"]`;
  const rowLink = (node, start) => `${table} button[aria-label^="采集整理 ${node}，${start}"]`;
  assert.match(await ui.text('main'), /America\/New_York.*GMT-4.*GMT-5/s);
  assert.equal(await ui.evaluate(`document.querySelectorAll('${grid} button[tabindex="0"]').length`), 1);
  assert.deepEqual(await ui.dimensions(`${grid} tbody th`), [128, 28]);
  assert.deepEqual(await ui.dimensions(`${grid} thead th:nth-child(2)`), [32, 28]);
  await ui.capture('review-112-hourly-runs.png');
  await ui.focus(slot('node-17', '00:00'));
  await ui.key('ArrowRight', 39);
  await ui.hasFocus(slot('node-17', '02:00'));
  assert.match(await ui.text(slot('node-17', '02:00')), /0/);
  await ui.key('ArrowRight', 39);
  await ui.hasFocus(slot('node-17', '04:00'));
  assert.match(await ui.text(slot('node-17', '04:00')), /未知/);
  await ui.key('ArrowDown', 40);
  await ui.hasFocus(slot('node-42', '04:00'));
  await ui.key('ArrowLeft', 37);
  await ui.key('ArrowLeft', 37);
  await ui.key('Enter', 13);
  assert.match(await ui.text(ui.detail), /node-42.*3 次.*GMT-4.*hourly-42-a.*GMT-5.*hourly-42-c/s);
  assert.doesNotMatch(await ui.text(ui.detail), /hourly-17-/);
  await ui.capture('review-112-hourly-runs-dst.png');
  await ui.closeDetail(slot('node-42', '00:00'));

  await ui.click('main button', '查看数值表');
  await ui.click(rowLink('node-17', '00:00'));
  assert.match(await ui.text(ui.detail), /node-17.*3 次.*GMT-4.*hourly-17-a.*GMT-5.*hourly-17-c/s);
  await ui.closeDetail(rowLink('node-17', '00:00'));
  assert.match(await ui.text(`${table} tr:has(button[aria-label^="采集整理 node-17，00:00"])`), /GMT-4.*GMT-5/s);
  await ui.resize(390, 950);
  assert.equal(await ui.hasPageOverflow(), false);
  const sticky = await ui.evaluate(`(() => {
    const label = document.querySelector('${grid} tbody th');
    const scroll = label.closest('[role="region"]');
    const before = label.getBoundingClientRect().left;
    scroll.scrollLeft = scroll.scrollWidth;
    return scroll.scrollLeft > 0 && Math.abs(label.getBoundingClientRect().left - before) < 1;
  })()`);
  assert.equal(sticky, true);

  await ui.focus('main select[aria-label="切换日期"]');
  await ui.expectMotion(150, 1, () => ui.key('ArrowDown', 40));
  await ui.reduceMotion();
  await ui.focus('main select[aria-label="切换日期"]');
  await ui.key('ArrowUp', 38);
  assert.match(await ui.text('main'), /GMT-4.*GMT-5/s);
  assert.equal(await ui.evaluate("document.querySelector('main').getAnimations({ subtree: true }).length"), 0);
  await ui.assertIsolated();
});
