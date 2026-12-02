import assert from 'node:assert/strict';
import test from 'node:test';
import { openBoarduiReviewFixture } from './boardui-review-electron-fixture.mjs';

async function openCase(t, name, hash, heading) {
  const ui = await openBoarduiReviewFixture(t, name);
  await ui.poll(() => ui.evaluate("location.hash.startsWith('#/') && !!document.querySelector('main h1')"));
  await ui.rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
  await ui.evaluate(`location.hash = ${JSON.stringify(hash)}`);
  const entry = hash.split('/')[1];
  await ui.poll(() => ui.evaluate(`location.hash === ${JSON.stringify(hash)} &&
    document.querySelector('.review-entry-id')?.textContent.startsWith(${JSON.stringify(entry)})`));
  assert.equal(await ui.evaluate("document.querySelector('main h1').textContent"), heading);
  return ui;
}

async function press(ui, name) {
  for (const type of ['keyDown', 'keyUp']) await ui.rpc('Input.dispatchKeyEvent', {
    type, key: name, code: name, windowsVirtualKeyCode: { Tab: 9, Enter: 13, Escape: 27 }[name],
    ...(type === 'keyDown' && name === 'Enter' ? { text: '\r' } : {}),
  });
}

async function focus(ui, selector) {
  await ui.evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);
  await focused(ui, selector);
}

function focused(ui, selector) {
  return ui.poll(() => ui.evaluate(`document.activeElement.matches(${JSON.stringify(selector)})`));
}

async function resize(ui, width, height, deviceScaleFactor = 1) {
  await ui.rpc('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor, mobile: false });
  await ui.poll(() => ui.evaluate(`innerWidth === ${width} && devicePixelRatio === ${deviceScaleFactor}`));
  await ui.evaluate('document.querySelector(\'.review-main\').scrollTop = 0');
}

async function choose(ui, label, value) {
  const selector = `select[aria-label=${JSON.stringify(label)}]`;
  await ui.evaluate(`{
    const field = document.querySelector(${JSON.stringify(selector)});
    field.value = ${JSON.stringify(value)};
    field.dispatchEvent(new Event('change', { bubbles: true }));
  }`);
}

async function snapshot(ui, name) {
  await ui.evaluate(`Promise.all(document.getAnimations().map(animation => animation.finished.catch(() => {})))`);
  await ui.screenshot(name);
}

async function reducedMotion(ui, enabled) {
  await ui.rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: enabled ? 'reduce' : 'no-preference' }] });
  await ui.poll(() => ui.evaluate(`document.querySelector('.review-motion-control input').checked === ${enabled}`));
}

test('064 changes visible results with the numbered page controls', async t => {
  const ui = await openCase(t, 'pagination-064', '#/064/pagination', '数字分页');
  await resize(ui, 1440, 960);
  const number = page => `.operations-page-controls [aria-label="第 ${page} 页"]`;
  const previous = '.operations-page-controls [aria-label="上一页"]';
  const next = '.operations-page-controls [aria-label="下一页"]';
  const ids = () => ui.evaluate("Array.from(document.querySelectorAll('.operations-page-results .operations-id'), item => item.textContent)");
  const visiblePages = () => ui.evaluate("Array.from(document.querySelectorAll('.operations-page-number'), button => Number(button.textContent))");
  assert.deepEqual(await visiblePages(), [1, 4, 5, 6, 10]);
  assert.equal(await ui.evaluate(`document.querySelector('${number(5)}').getAttribute('aria-current')`), 'page');
  assert.equal(await ui.evaluate("document.querySelectorAll('.operations-page-gap[aria-hidden=true]').length"), 2);
  assert.deepEqual(await ids(), ['RES-064-09', 'RES-064-10']);
  await snapshot(ui, 'review-064-numeric-pages.png');
  await focus(ui, number(6));
  await press(ui, 'Enter');
  await focused(ui, number(6));
  assert.deepEqual(await visiblePages(), [1, 5, 6, 7, 10]);
  assert.deepEqual(await ids(), ['RES-064-11', 'RES-064-12']);
  await ui.click(number(1));
  assert.equal(await ui.evaluate(`document.querySelector('${previous}').ariaDisabled`), 'true');
  assert.deepEqual(await ids(), ['RES-064-01', 'RES-064-02']);
  await focus(ui, previous);
  await press(ui, 'Enter');
  await focused(ui, previous);
  assert.deepEqual(await ids(), ['RES-064-01', 'RES-064-02']);
  await ui.click(number(10));
  assert.equal(await ui.evaluate(`document.querySelector('${next}').ariaDisabled`), 'true');
  assert.deepEqual(await ids(), ['RES-064-19', 'RES-064-20']);
  await focus(ui, previous);
  await press(ui, 'Enter');
  await focused(ui, previous);
  assert.deepEqual(await ids(), ['RES-064-17', 'RES-064-18']);
  await focus(ui, next);
  await press(ui, 'Enter');
  await focused(ui, next);
  assert.equal(await ui.evaluate(`document.querySelector('${next}').ariaDisabled`), 'true');

  for (let page = 10; page > 5; page--) await ui.click(previous);
  await resize(ui, 320, 820, 1.25);
  await choose(ui, '主题', 'violet');
  await reducedMotion(ui, true);
  assert.deepEqual(await ui.evaluate(`Array.from(document.querySelectorAll('.operations-page-step'), button => ({
    label: button.ariaLabel, display: getComputedStyle(button.querySelector('span')).display,
    width: button.getBoundingClientRect().width,
  }))`), [{ label: '上一页', display: 'none', width: 32 }, { label: '下一页', display: 'none', width: 32 }]);
  assert(await ui.evaluate("document.querySelector('main').scrollWidth === document.querySelector('main').clientWidth"));
  assert(await ui.evaluate("document.querySelector('.operations-page-controls').scrollWidth === document.querySelector('.operations-page-controls').clientWidth"));
  await snapshot(ui, 'review-064-numeric-pages-narrow.png');
});

test('124 reconciles its metrics, chart and drill-down from the same completed query', async t => {
  const ui = await openCase(t, 'collection-124', '#/124/template-marketing', '采集成果概览');
  await resize(ui, 1440, 960);
  const sourceButton = '.operations-sources tbody tr:first-child button';
  const sourceFilter = 'select[aria-label="选择采集"]';
  const time = '.operations-report-meta time';
  const summary = () => ui.evaluate(`({
    metrics: Array.from(document.querySelectorAll('.operations-metrics dd'), item => parseInt(item.textContent, 10)),
    bars: Array.from(document.querySelectorAll('.operations-chart-level span'), item => Number(item.textContent)),
    sources: Array.from(document.querySelectorAll('.operations-sources tbody tr'), row => [row.cells[0].textContent, Number(row.cells[1].textContent)]),
    runs: Array.from(document.querySelectorAll('[data-kind=runs] tbody button'), button => button.textContent),
    reading: document.querySelector('${time}').dateTime,
  })`);
  const initial = await summary();
  assert.deepEqual(initial.metrics, [12, 10, 3]);
  assert.deepEqual(initial.sources, [['素材更新', 7], ['版本公告', 3], ['行业资料', 2]]);
  assert.equal(initial.bars.reduce((total, count) => total + count, 0), 12);
  assert.equal(new Set(initial.runs).size, 12);
  const wide = await ui.evaluate(`{
    const width = selector => document.querySelector(selector).getBoundingClientRect().width;
    const top = selector => document.querySelector(selector).getBoundingClientRect().top;
    [width('.operations-overview'), width('.operations-metrics > div'), top('.operations-collection-chart') === top('.operations-sources')];
  }`);
  assert.deepEqual(wide, [1000, 176, true]);
  await snapshot(ui, 'review-124-collection-wide.png');

  await choose(ui, '统计周期', '7');
  assert.deepEqual((await summary()).metrics, [7, 6, 2]);
  await focus(ui, sourceButton);
  await press(ui, 'Enter');
  await focused(ui, sourceFilter);
  assert.equal(await ui.evaluate(`document.querySelector('${sourceFilter}').value`), 'materials');
  assert.equal(await ui.evaluate("document.querySelector('select[aria-label=统计周期]').value"), '7');
  const selected = await summary();
  assert.deepEqual(selected, {
    metrics: [5, 4, 2], bars: [1, 0, 1, 0, 1, 1, 1], sources: [['素材更新', 5]],
    runs: ['RUN-124-12', 'RUN-124-11', 'RUN-124-10', 'RUN-124-08', 'RUN-124-06'], reading: '2026-12-02T15:50:00+08:00',
  });
  assert.match(await ui.evaluate("document.querySelector('.operations-report-meta').textContent"), /2026-11-26 至 2026-12-02 · Asia\/Shanghai/);

  const overnight = 'button[aria-label="查看运行 RUN-124-06"]';
  await focus(ui, overnight);
  await press(ui, 'Enter');
  const dialog = '.operations-detail[open]';
  await focused(ui, `${dialog} h2 span`);
  const overnightDetail = await ui.evaluate(`document.querySelector('${dialog}').innerText`);
  assert.match(overnightDetail, /RUN-124-06[\s\S]*2026-11-26 00:05[\s\S]*RES-124-05[\s\S]*RES-124-06/);
  await press(ui, 'Escape');
  await focused(ui, overnight);
  const failedRun = 'button[aria-label="查看运行 RUN-124-08"]';
  await focus(ui, failedRun);
  await press(ui, 'Enter');
  await focused(ui, `${dialog} h2 span`);
  assert.match(await ui.evaluate(`document.querySelector('${dialog}').innerText`), /RUN-124-08[\s\S]*失败[\s\S]*未返回可核对的正文/);
  await press(ui, 'Escape');
  await focused(ui, failedRun);

  const refresh = '.operations-refresh';
  await ui.click(refresh, '模拟刷新失败');
  assert.deepEqual(await summary(), selected);
  assert.match(await ui.evaluate("document.querySelector('.operations-overview [role=alert]').innerText"), /当前显示上次更新的记录/);
  await choose(ui, '主题', 'light');
  await ui.evaluate("document.querySelector('main').scrollTop = 0");
  await snapshot(ui, 'review-124-collection-refresh-failure.png');
  await focused(ui, refresh);
  await press(ui, 'Enter');
  assert.equal(await ui.evaluate("document.querySelector('.operations-overview [role=alert]') === null"), true);
  assert.deepEqual(await summary(), { ...selected, reading: '2026-12-02T16:00:00+08:00' });

  await resize(ui, 780, 980, 1.25);
  await choose(ui, '主题', 'violet');
  await reducedMotion(ui, true);
  const tops = await ui.evaluate(`['.operations-metrics', '.operations-collection-chart', '.operations-sources', '.operations-run-records']
    .map(selector => document.querySelector(selector).getBoundingClientRect().top)`);
  assert(tops.every((top, index) => index === 0 || top > tops[index - 1]));
  assert(await ui.evaluate("document.querySelector('main').scrollWidth === document.querySelector('main').clientWidth"));
  await focus(ui, 'select[aria-label="统计周期"]');
  for (const selector of [sourceFilter, '.operations-controls button:first-of-type', refresh, sourceButton, '.operations-run-records .operations-table-viewport', 'button[aria-label="查看运行 RUN-124-12"]']) {
    await press(ui, 'Tab');
    await focused(ui, selector);
  }
  await ui.evaluate("document.querySelector('main').scrollTop = 0");
  await snapshot(ui, 'review-124-collection-narrow.png');
  await ui.click('.operations-controls button', '清除筛选');
  assert.equal(await ui.evaluate("document.querySelector('.operations-report').getAnimations().length"), 0);
  assert.deepEqual(await summary(), { ...initial, reading: '2026-12-02T16:00:00+08:00' });
});

test('125 keeps independent Issue filters and exposes keyboard sorting and detail', async t => {
  const ui = await openCase(t, 'dense-125', '#/125/template-finance', '密集工作项筛选');
  await resize(ui, 1440, 960);
  const viewport = '.operations-issue-viewport';
  const project = 'select[aria-label="项目"]';
  const state = 'select[aria-label="状态"]';
  const idHeader = '[data-kind=issues] thead th:first-child';
  const ids = () => ui.evaluate("Array.from(document.querySelectorAll('[data-kind=issues] tbody tr'), row => row.cells[0].textContent)");
  const counts = () => ui.evaluate("Array.from(document.querySelectorAll('.operations-dense-metrics dd'), item => Number(item.textContent))");
  const sorted = () => ui.evaluate(`document.querySelector('${idHeader}').getAttribute('aria-sort')`);
  const layout = await ui.evaluate(`{
    const bounds = selector => document.querySelector(selector).getBoundingClientRect();
    [bounds('.operations-dense').width, bounds('.operations-controls').height, bounds('.operations-dense-metrics').height,
      bounds('${idHeader}').height, bounds('[data-kind=issues] tbody tr:first-child').height];
  }`);
  assert.deepEqual(layout, [920, 48, 64, 36, 34]);
  assert.deepEqual(await counts(), [14, 3, 5]);
  await snapshot(ui, 'review-125-dense-issues-wide.png');

  await choose(ui, '项目', 'release');
  await choose(ui, '状态', '阻塞');
  assert.deepEqual(await counts(), [2, 2, 0]);
  const blocked = ['I-125-108', 'I-125-103'];
  assert.deepEqual(await ids(), blocked);
  assert.match(await ui.evaluate("document.querySelector('[data-kind=issues] tbody').innerText"), /普通任务[\s\S]*功能改进/);
  assert.equal(await sorted(), 'none');
  await focus(ui, `${idHeader} button`);
  await press(ui, 'Enter');
  await focused(ui, `${idHeader} button`);
  assert.equal(await sorted(), 'ascending');
  assert.deepEqual(await ids(), [...blocked].reverse());
  await press(ui, 'Enter');
  assert.equal(await sorted(), 'descending');
  assert.deepEqual(await ids(), blocked);
  await press(ui, 'Enter');
  assert.equal(await sorted(), 'none');
  assert.deepEqual(await ids(), blocked);

  const issueButton = '[data-kind=issues] tbody button[aria-label^="打开工作项 I-125-103"]';
  await focus(ui, issueButton);
  await press(ui, 'Enter');
  const dialog = '.operations-detail[open]';
  await focused(ui, `${dialog} h2 span`);
  assert.match(await ui.evaluate(`document.querySelector('${dialog}').innerText`), /I-125-103[\s\S]*发布检查[\s\S]*阻塞[\s\S]*文档整理/);
  await choose(ui, '主题', 'light');
  await snapshot(ui, 'review-125-filtered-issue-detail.png');
  await press(ui, 'Escape');
  await focused(ui, issueButton);
  assert.deepEqual(await counts(), [2, 2, 0]);
  await ui.click('.operations-controls button', '清除状态');
  assert.deepEqual(await ui.evaluate(`[document.querySelector('${project}').value, document.querySelector('${state}').value]`), ['release', '']);
  assert.deepEqual(await counts(), [8, 2, 3]);
  assert.deepEqual(await ids(), ['I-125-108', 'I-125-103', 'I-125-102', 'I-125-105', 'I-125-101', 'I-125-107', 'I-125-104', 'I-125-106']);
  await choose(ui, '状态', '阻塞');
  await ui.click('.operations-controls button', '重置筛选');
  assert.deepEqual(await ui.evaluate(`[document.querySelector('${project}').value, document.querySelector('${state}').value]`), ['', '']);
  assert.deepEqual(await counts(), [14, 3, 5]);

  await resize(ui, 780, 960, 1.25);
  await choose(ui, '主题', 'violet');
  await reducedMotion(ui, true);
  assert(await ui.evaluate(`(async () => {
    const host = document.querySelector('main');
    const table = document.querySelector('${viewport}');
    await table.scrollTo(80, 90);
    return host.scrollWidth === host.clientWidth && table.scrollLeft > 0 && table.scrollTop > 0 &&
      getComputedStyle(document.querySelector('${idHeader}')).position === 'sticky' &&
      Math.abs(document.querySelector('${idHeader}').getBoundingClientRect().top - table.getBoundingClientRect().top) <= 1;
  })()`));
  await choose(ui, '项目', 'release');
  assert.deepEqual(await ui.evaluate(`{
    const table = document.querySelector('${viewport}');
    [table.scrollLeft, table.scrollTop, document.querySelector('.operations-report').getAnimations().length];
  }`), [0, 0, 0]);
  assert.deepEqual(await counts(), [8, 2, 3]);
  await snapshot(ui, 'review-125-dense-issues-narrow.png');
});
