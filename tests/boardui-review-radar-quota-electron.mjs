import assert from 'node:assert/strict';
import test from 'node:test';
import { openBoarduiReviewFixture } from './boardui-review-electron-fixture.mjs';

async function openCase(t, prefix, hash, title) {
  const ui = await openBoarduiReviewFixture(t, prefix);
  const { evaluate, poll, rpc } = ui;
  const resize = (width, height, deviceScaleFactor = 1) => rpc('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor, mobile: false,
  });
  await resize(1280, 860);
  await rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await evaluate(`location.hash = ${JSON.stringify(hash)}`);
  await poll(() => evaluate(`document.querySelector('.review-catalogue [aria-current="page"]')?.hash === ${JSON.stringify(hash)}`));
  const contents = selector => evaluate(`document.querySelector(${JSON.stringify(selector)})?.innerText ?? ''`);
  assert.equal(await contents('main h1'), title);
  const focus = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);
  const hasFocus = selector => poll(() => evaluate(`document.activeElement.matches(${JSON.stringify(selector)})`));
  const key = async (key, windowsVirtualKeyCode) => {
    for (const type of ['keyDown', 'keyUp']) {
      await rpc('Input.dispatchKeyEvent', {
        type, key, code: key, windowsVirtualKeyCode,
        ...(key === 'Enter' && type === 'keyDown' ? { text: '\r' } : {}),
      });
    }
  };
  const select = (label, value) => evaluate(`(() => {
    const select = document.querySelector(${JSON.stringify(`select[aria-label="${label}"]`)});
    select.value = ${JSON.stringify(value)};
    select.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  const measure = selector => evaluate(`(() => {
    const { width, height } = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
    return [width, height];
  })()`);
  const capture = async name => {
    await evaluate('Promise.all(document.getAnimations().map(animation => animation.finished.catch(() => {})))');
    await ui.screenshot(name);
  };
  const effects = () => evaluate(`({
    resources: performance.getEntriesByType('resource').map(entry => entry.name),
    local: Object.entries(localStorage), session: Object.entries(sessionStorage),
  })`);
  const originalEffects = await effects();
  const assertIsolated = async () => assert.deepEqual(await effects(), originalEffects);
  const hasOverflow = () => evaluate(`document.querySelector('main').scrollWidth > document.querySelector('main').clientWidth`);
  return { ...ui, contents, focus, hasFocus, key, resize, select, measure, capture, assertIsolated, hasOverflow };
}

test('103 compares normalised axes and exposes incompatible units and missing denominators', async t => {
  const ui = await openCase(t, 'radar-103', '#/103/radar-chart-card', '同量纲节点样例雷达');
  const axes = 'main [role="group"][aria-label="雷达图轴"] button';
  const axis = (name) => `${axes}[aria-label^="${name}，"]`;
  const table = 'main table[aria-label="节点对照原值"]';
  const details = 'main [aria-label="轴值明细"]';
  const recordIds = () => ui.evaluate(`Array.from(document.querySelectorAll('${details} code'), record => record.textContent)`);
  assert.equal(await ui.evaluate(`document.querySelectorAll('${axes}').length`), 5);
  assert.deepEqual(await ui.measure('.review-radar-card'), [480, 360]);
  assert.deepEqual(await ui.measure('.review-radar-plot svg'), [216, 216]);
  assert.equal(await ui.evaluate("document.querySelectorAll('.review-radar-plot [data-series-area]').length"), 1);
  await ui.capture('review-103-radar.png');

  await ui.focus(axis('材料齐备'));
  await ui.key('ArrowRight', 39);
  await ui.hasFocus(axis('完成提取'));
  await ui.key('Enter', 13);
  assert.match(await ui.contents(details), /完成提取.*18 \/ 20 份.*18 ÷ 20 × 100% = 90%/s);
  assert.deepEqual(await recordIds(), ['radar-complete-a-extraction', 'radar-complete-b-extraction']);
  await ui.capture('review-103-radar-source.png');
  await ui.key('Escape', 27);
  await ui.hasFocus(axis('完成提取'));

  await ui.select('对照数据', 'issues');
  assert.equal(await ui.evaluate("document.querySelectorAll('.review-radar-plot [data-series-area]').length"), 0);
  assert.equal(await ui.evaluate("document.querySelectorAll('.review-radar-plot [data-series-point]').length"), 6);
  await ui.focus(axis('完成提取'));
  await ui.key('Enter', 13);
  assert.match(await ui.contents(details), /24 s.*单位为秒.*42 s.*单位为秒/s);
  await ui.key('Escape', 27);
  await ui.key('ArrowDown', 40);
  await ui.hasFocus(axis('复核通过'));
  await ui.key('Enter', 13);
  assert.match(await ui.contents(details), /7 项.*分母未提供/s);
  assert.deepEqual(await recordIds(), ['radar-issues-a-review', 'radar-issues-b-review']);
  await ui.key('Escape', 27);
  await ui.capture('review-103-radar-gap.png');

  await ui.click('main button[aria-pressed]', '节点 B');
  assert.equal(await ui.evaluate("document.querySelectorAll('.review-radar-plot [data-series-point=\"b\"]').length"), 0);
  await ui.click('main button', '原值表');
  assert.equal(await ui.evaluate("parseFloat(getComputedStyle(document.querySelector('.review-radar-content')).animationDuration) * 1000"), 150);
  assert.match(await ui.contents(table), /完成提取.*24 s.*单位为秒.*复核通过.*7 项.*分母未提供/s);
  await ui.capture('review-103-radar-values.png');
  await ui.click('.review-motion-control input');
  await ui.click('main button', '图形');
  assert.equal(await ui.evaluate("document.querySelector('.review-radar-content').getAnimations({ subtree: true }).length"), 0);
  await ui.resize(320, 1024, 1.25);
  assert.equal(await ui.hasOverflow(), false);
  assert.equal(await ui.evaluate("getComputedStyle(document.querySelector('.review-radar-layout')).gridTemplateColumns.split(' ').length"), 1);
  await ui.capture('review-103-radar-narrow.png');
  await ui.assertIsolated();
});

test('104 uses known limits for linear and radial usage while keeping original readings', async t => {
  const ui = await openCase(t, 'quota-104', '#/104/radial-chart-card', '同作用域多额度环');
  const card = '.review-quota-card';
  const rings = 'main svg[aria-label="额度环图"]';
  const quota = 'main [role="group"][aria-label="用量读数"]';
  const calls = `${quota} button[aria-label^="调用次数，"]`;
  const tokens = `${quota} button[aria-label^="会话用量，"]`;
  const source = 'main [aria-label="用量来源"]';
  assert.deepEqual(await ui.measure(card), [392, 264]);
  assert.deepEqual(await ui.measure(rings), [152, 152]);
  await ui.select('额度数据', 'single');
  assert.equal(await ui.evaluate(`!!document.querySelector('${rings}')`), false);
  assert.equal(await ui.evaluate('document.querySelector("main [role=meter]").getAttribute("aria-valuenow")'), '60');
  assert.match(await ui.contents(quota), /60\s*\/\s*100 次.*50,000 token.*上限未提供/s);
  assert.doesNotMatch(await ui.evaluate(`document.querySelector('${tokens}').ariaLabel`), /%/);
  await ui.capture('review-104-quota-linear.png');

  await ui.select('额度数据', 'multiple');
  assert.deepEqual(await ui.measure(rings), [152, 152]);
  assert.match(await ui.contents(tokens), /50,000\s*\/\s*80,000 token/);
  await ui.focus(tokens);
  assert.match(await ui.evaluate(`document.activeElement.ariaLabel`), /50,000 \/ 80,000 token，62\.5%/);
  await ui.key('Enter', 13);
  assert.equal(await ui.evaluate(`document.querySelector('${tokens}').ariaPressed`), 'true');
  assert.match(await ui.contents('.review-quota-center'), /会话用量.*62\.5%/s);
  assert.equal(await ui.contents(`${source} code`), 'quota-multiple-tokens');
  await ui.capture('review-104-quota-rings.png');
  await ui.key('Enter', 13);
  assert.equal(await ui.evaluate(`document.querySelector('${tokens}').ariaPressed`), 'false');
  assert.equal(await ui.contents(source), '');
  await ui.select('额度数据', 'exceeded');
  assert.equal(await ui.evaluate(`parseFloat(getComputedStyle(document.querySelector('${rings} [data-quota-fill="calls"]')).transitionDuration) * 1000`), 150);
  await ui.focus(calls);
  await ui.key('Enter', 13);
  assert.match(await ui.contents(calls), /125\s*\/\s*100 次.*超出上限/s);
  assert.match(await ui.contents('.review-quota-center'), /125%/);
  assert.equal(await ui.contents(`${source} code`), 'quota-exceeded-calls');
  assert.equal(await ui.evaluate(`document.querySelector('${rings} [data-quota-fill="calls"]').getAttribute('stroke-dasharray')`), '100 100');
  await ui.capture('review-104-quota-exceeded.png');
  await ui.click('.review-motion-control input');
  await ui.select('额度数据', 'multiple');
  assert.equal(await ui.evaluate(`document.querySelector('${rings}').getAnimations({ subtree: true }).length`), 0);
  await ui.resize(320, 1024, 1.25);
  assert.equal(await ui.hasOverflow(), false);
  await ui.capture('review-104-quota-narrow.png');
  await ui.assertIsolated();
});
