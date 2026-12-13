import assert from 'node:assert/strict';
import test from 'node:test';
import { openBoarduiReviewFixture } from './boardui-review-electron-fixture.mjs';

async function openFlowCase(t, name, hash, title) {
  const window = await openBoarduiReviewFixture(t, name);
  const { evaluate, rpc, poll } = window;
  const resize = (width, height = 820, deviceScaleFactor = 1) =>
    rpc('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor, mobile: false });
  const text = selector => evaluate('document.querySelector(' + JSON.stringify(selector) + ')?.innerText ?? ""');
  const focus = selector => evaluate('document.querySelector(' + JSON.stringify(selector) + ').focus()');
  const hasFocus = selector => poll(() => evaluate('document.activeElement.matches(' + JSON.stringify(selector) + ')'));
  const key = async (key, windowsVirtualKeyCode) => {
    for (const type of ['keyDown', 'keyUp']) {
      await rpc('Input.dispatchKeyEvent', {
        type, key, code: key, windowsVirtualKeyCode,
        ...(type === 'keyDown' && key === 'Enter' ? { text: '\r' } : {}),
      });
    }
  };
  const changeSelect = (selector, value) => evaluate('(() => {const field = document.querySelector(' +
    JSON.stringify(selector) + '); field.value = ' + JSON.stringify(value) +
    '; field.dispatchEvent(new Event("change", { bubbles: true })); })()');
  const detail = 'main dialog[open]';
  const closeDetail = async selector => {
    await key('Escape', 27);
    await hasFocus(selector);
    assert.equal(await text(detail), '');
  };
  const screenshot = async (filename) => {
    await evaluate('Promise.all(document.getAnimations().map(animation => animation.finished.catch(() => {})))');
    await window.screenshot(filename);
  };

  await resize(1280, 820, 1.25);
  await rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await evaluate('location.hash = ' + JSON.stringify(hash));
  await poll(async () => (await text('main .review-entry-id')).startsWith(hash.slice(2, 5)));
  assert.equal(await text('main h1'), title);
  return { ...window, resize, text, focus, hasFocus, key, changeSelect, detail, closeDetail, screenshot };
}

test('105 keeps cohort and prior-stage denominators distinct and reports returns without a funnel', async t => {
  const ui = await openFlowCase(t, 'funnel-105', '#/105/funnel-chart-card', '一次性流转漏斗');
  const card = 'main .review-flow-funnel';
  const plot = card + ' [role="group"][aria-label="阶段流转图"]';
  const admitted = plot + ' button[aria-label^="已受理，"]';
  const assigned = plot + ' button[aria-label^="已分派，"]';
  const sample = card + ' select[aria-label="样例批次"]';
  const table = card + ' table[aria-label="阶段明细"]';
  const visible = selector => ui.evaluate('Boolean(document.querySelector(' + JSON.stringify(selector) +
    ')?.getClientRects().length)');
  const rows = table + ' tbody tr';
  assert.match(await ui.text(plot), /100%.*已受理.*10 件.*60%.*已分派.*6 件.*60%.*30%.*已交付.*3 件.*50%/s);
  assert.equal(await ui.evaluate('document.querySelectorAll(' + JSON.stringify(plot + ' button[tabindex="0"]') + ').length'), 1);
  await ui.screenshot('review-105-funnel-wide.png');

  await ui.focus(admitted);
  await ui.key('ArrowRight', 39);
  await ui.hasFocus(assigned);
  await ui.key('Enter', 13);
  await ui.hasFocus(ui.detail + ' h2');
  const detail = await ui.text(ui.detail);
  assert.match(detail, /已分派.*6 件.*6\s*\/\s*10.*60%/s);
  assert.equal(await ui.evaluate('document.querySelectorAll("main dialog[open] ol li").length'), 6);
  assert.match(detail, /IN-01.*IN-06/s);
  assert.equal(detail.match(/ST-01-2/g)?.length, 1);
  assert.doesNotMatch(detail, /IN-07/);
  await ui.closeDetail(assigned);

  await ui.click(card + ' button', '阶段明细');
  assert.equal(await visible(table), true);
  assert.deepEqual(await ui.evaluate('Array.from(document.querySelectorAll(' + JSON.stringify(rows)
    + '), row => [...row.cells].map(cell => cell.innerText))'), [
    ['已受理', '10 件', '100%', '首段'],
    ['已分派', '6 件', '60%', '60%（6 / 10）'],
    ['已交付', '3 件', '30%', '50%（3 / 6）'],
  ]);
  await ui.click(card + ' button', '返回图形');

  await ui.changeSelect(sample, 'zero');
  await ui.poll(async () => /不适用/.test(await ui.text(plot)));
  assert.match(await ui.text(plot), /已分派.*0 件.*0%.*已交付.*0 件.*不适用/s);
  const transition = card + ' .review-matrix-transition-to';
  await ui.poll(() => ui.evaluate('document.querySelector(' + JSON.stringify(transition) + ')'
    + '?.getAnimations().some(animation => animation.effect.getTiming().duration === 160)'));
  await ui.changeSelect(sample, 'return');
  await ui.poll(() => visible(table));
  assert.equal(await visible(plot), false);
  assert.match(await ui.text(card), /回流.*不能计算单向转化率/);
  const returned = table + ' button[aria-label="已分派"]';
  await ui.click(returned);
  assert.match(await ui.text(ui.detail), /IN-02.*已受理.*已分派.*已受理.*ST-02-R/s);
  await ui.closeDetail(returned);
  await ui.screenshot('review-105-funnel-return.png');

  await ui.click('.review-motion-control input');
  await ui.changeSelect(sample, 'normal');
  await ui.poll(() => visible(plot));
  assert.equal(await ui.evaluate('document.querySelector(' + JSON.stringify(card) + ').getAnimations({ subtree: true }).length'), 0);
  await ui.resize(320, 820, 1.25);
  await ui.poll(() => visible(table));
  assert.equal(await visible(plot), false);
  assert.equal(await ui.evaluate('document.querySelector("main").scrollWidth <= document.querySelector("main").clientWidth'), true);
  await ui.changeSelect('.review-toolbar select[aria-label="主题"]', 'light');
  await ui.poll(() => ui.evaluate('document.documentElement.dataset.theme === "light"'));
  await ui.screenshot('review-105-funnel-narrow.png');
});

test('106 preserves reciprocal handoffs, stable IDs and local source records', async t => {
  const ui = await openFlowCase(t, 'sankey-106', '#/106/sankey-chart-card', '项目历史交接流向');
  const card = 'main .review-flow-handoff';
  const scope = card + ' select[aria-label="统计范围"]';
  const plot = card + ' [role="group"][aria-label="交接流向图"]';
  const start = plot + ' button[aria-label^="策划编辑，发送方"]';
  const end = plot + ' button[aria-label^="策划编辑，接收方"]';
  const aToB = plot + ' button[aria-label^="策划编辑到内容撰写，"]';
  const bToA = plot + ' button[aria-label^="内容撰写到策划编辑，"]';
  const table = card + ' table[aria-label="交接方向"]';
  const visible = selector => ui.evaluate('Boolean(document.querySelector(' + JSON.stringify(selector) +
    ')?.getClientRects().length)');
  assert.match(await ui.text(card), /3 次.*事实核查 0 次/s);
  assert.equal(await visible(start), true);
  assert.equal(await visible(end), true);
  assert.equal(await ui.evaluate('document.querySelectorAll(' + JSON.stringify(plot + ' svg path') + ').length'), 2);
  assert.deepEqual(await ui.evaluate('(() => { const chart = document.querySelector(' + JSON.stringify(plot) +
    '); const bounds = chart.getBoundingClientRect(); const drawing = chart.querySelector("svg").getBoundingClientRect();' +
    'return [bounds.height, drawing.height, drawing.top - bounds.top]; })()'), [200, 200, 0]);
  await ui.screenshot('review-106-sankey-wide.png');

  await ui.focus(start);
  assert.match(await ui.text(card + ' .review-flow-handoff-readout'), /策划编辑.*已归档.*发送方.*2 次.*66\.7%.*2 \/ 3/s);
  await ui.key('ArrowRight', 39);
  await ui.hasFocus(aToB);
  await ui.key('Enter', 13);
  await ui.hasFocus(ui.detail + ' h2');
  assert.match(await ui.text(ui.detail), /策划编辑.*内容撰写.*2 次.*FLOW-01.*FLOW-02/s);
  assert.equal(await ui.evaluate('document.querySelectorAll("main dialog[open] ol li").length'), 2);
  assert.doesNotMatch(await ui.text(ui.detail), /FLOW-03/);
  const record = ui.detail + ' button[aria-label="查看 FLOW-02 原记录"]';
  await ui.click(record);
  await ui.hasFocus(ui.detail + ' h3');
  assert.match(await ui.text(ui.detail), /FLOW-02.*固定历史记录.*2026-11-27.*交付引用核对清单/s);
  await ui.screenshot('review-106-sankey-origin.png');
  await ui.click(ui.detail + ' button', '返回交接记录');
  await ui.hasFocus(record);
  await ui.closeDetail(aToB);

  await ui.focus(end);
  await ui.key('ArrowLeft', 37);
  await ui.hasFocus(bToA);
  await ui.key('Enter', 13);
  assert.match(await ui.text(ui.detail), /1 次.*FLOW-03/s);
  assert.doesNotMatch(await ui.text(ui.detail), /FLOW-01|FLOW-02/);
  await ui.closeDetail(bToA);

  await ui.click(card + ' button', '按方向查看');
  assert.equal(await visible(plot), false);
  assert.match(await ui.text(table), /策划编辑.*已归档.*内容撰写.*2 次.*66\.7%.*内容撰写.*策划编辑.*1 次.*33\.3%.*事实核查.*0 次/s);
  await ui.click(card + ' button', '流向图');
  await ui.changeSelect(scope, 'day');
  await ui.poll(() => ui.evaluate('document.querySelector(' + JSON.stringify(card + ' .review-matrix-transition-to') + ')'
    + '?.getAnimations().some(animation => animation.effect.getTiming().duration === 160)'));
  await ui.click('.review-motion-control input');
  await ui.changeSelect(scope, 'week');
  await ui.poll(async () => /交接共 3 次/.test(await ui.text(card)));
  assert.equal(await ui.evaluate('document.querySelector(' + JSON.stringify(card) + ').getAnimations({ subtree: true }).length'), 0);
  await ui.resize(320, 820, 1.25);
  await ui.poll(() => visible(table));
  assert.equal(await visible(plot), false);
  assert.equal(await ui.evaluate('document.querySelector("main").scrollWidth <= document.querySelector("main").clientWidth'), true);
  await ui.changeSelect('.review-toolbar select[aria-label="主题"]', 'violet');
  await ui.poll(() => ui.evaluate('document.documentElement.dataset.theme === "violet"'));
  await ui.screenshot('review-106-sankey-narrow.png');
});
