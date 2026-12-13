import assert from 'node:assert/strict';
import test from 'node:test';
import { openBoarduiReviewFixture } from './boardui-review-electron-fixture.mjs';

test('073 selects a single instant during fall-back and restores the prior selection on dismiss', async t => {
  const window = await openBoarduiReviewFixture(t, 'scheduler');
  const { evaluate, rpc, click, poll, screenshot } = window;
  const opener = 'main button[aria-haspopup="dialog"]';
  const panel = 'main [role="dialog"][aria-label="单次时段选择"]';
  const slot = instant => `${panel} button:has(time[datetime="${instant}"])`;
  const day = date => `${panel} [role=grid] button[aria-label="${date}"]`;
  const first = '2026-11-01T05:30:00Z';
  const second = '2026-11-01T06:30:00Z';
  const query = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const activeIs = selector => evaluate(`document.activeElement === ${query(selector)}`);
  const selected = () => evaluate(`${query(`${panel} button[aria-pressed="true"] time`)}?.dateTime`);
  const confirmation = `${panel} button[type="submit"]`;
  const result = 'main [role="status"][aria-label="已确认时段"]';
  const columns = `${panel} form > div:first-child`;
  const dismissFocus = async () => {
    await poll(() => evaluate(`!${query(panel)}.matches(':popover-open')`));
    assert(await activeIs(opener));
  };
  async function key(name, code) {
    for (const type of ['keyDown', 'keyUp']) {
      await rpc('Input.dispatchKeyEvent', {
        type, key: name, code: name, windowsVirtualKeyCode: code,
        ...(type === 'keyDown' && name === 'Enter' ? { text: '\r' } : {}),
      });
    }
  }
  async function setTimeZone(value) {
    await evaluate(`(() => {
      const select = ${query(`${panel} select[aria-label="时区"]`)};
      select.value = ${JSON.stringify(value)};
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
  }
  async function resize(width, height) {
    await rpc('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await poll(() => evaluate(`innerWidth === ${width} && innerHeight === ${height}`));
  }
  const finishMotion = () => evaluate(`Promise.all(${query(panel)}.getAnimations({ subtree: true }).map(animation => animation.finished))`);

  await rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await resize(1240, 800);
  await evaluate('location.hash = "#/073/meeting-scheduler"');
  await poll(() => evaluate(`location.hash === "#/073/meeting-scheduler" && document.activeElement === document.querySelector('main h1')`));
  assert(await evaluate(`Boolean(${query(opener)})`), '073 offers an interactive time-slot chooser');
  await click(opener);
  await poll(() => activeIs(day('2026-11-01')));
  assert(await evaluate(`${query(confirmation)}.disabled`));
  assert.match(await evaluate(`${query(slot(first))}.innerText`), /01:30\s+UTC-04:00/);
  assert.match(await evaluate(`${query(slot(second))}.innerText`), /01:30\s+UTC-05:00/);
  const boundaryContrast = await evaluate(String.raw`(() => {
    const style = getComputedStyle(${query(slot(first))});
    const luminance = color => color.match(/\d+/g).slice(0, 3).map(value => Number(value) / 255)
      .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
      .reduce((sum, value, i) => sum + value * [0.2126, 0.7152, 0.0722][i], 0);
    const border = luminance(style.borderTopColor), surface = luminance(style.backgroundColor);
    return (Math.max(border, surface) + 0.05) / (Math.min(border, surface) + 0.05);
  })()`);
  assert(boundaryContrast >= 3, `available slot boundary contrast is ${boundaryContrast.toFixed(2)}:1`);
  for (const [instant, reason] of [['2026-11-01T04:30:00Z', /已过期/], ['2026-11-01T07:30:00Z', /时段冲突/]]) {
    assert(await evaluate(`${query(slot(instant))}.disabled`));
    assert.match(await evaluate(`${query(slot(instant))}.innerText`), reason);
  }

  await key('ArrowRight', 39);
  await poll(() => activeIs(day('2026-11-02')));
  await key('Enter', 13);
  await poll(() => evaluate(`!${query(slot(second))}`));
  await key('ArrowLeft', 37);
  await key('Enter', 13);
  await click(slot(second));
  assert.equal(await selected(), second);
  assert.equal(await evaluate(`getComputedStyle(${query(panel)}).animationDuration`), '0.16s');
  assert.match(await evaluate(`getComputedStyle(${query(slot(second))}).transitionDuration`), /0\.12s/);
  assert.equal(await evaluate(`${query(slot(second))}.getBoundingClientRect().height`), 32);
  assert.equal(await evaluate(`new Set([...${query(columns)}.children].map(section => section.getBoundingClientRect().top)).size`), 1);
  await finishMotion();
  await screenshot('review-073-meeting-scheduler.png');
  await click(`${panel} label`, '24 小时制');
  assert.match(await evaluate(`${query(slot(second))}.innerText`), /上午\s*1:30\s+UTC-05:00/);
  assert.equal(await selected(), second);

  await setTimeZone('Asia/Shanghai');
  assert.match(await evaluate(`${query(slot(second))}.innerText`), /下午\s*2:30\s+UTC\+08:00/);
  assert.equal(await selected(), second);
  await click(confirmation);
  await dismissFocus();
  assert.match(await evaluate(`${query(result)}.innerText`), /已确认示例/);
  assert.equal(await evaluate(`${query(`${result} time`)}.dateTime`), second);

  await click(opener);
  await poll(async () => (await selected()) === second);
  await setTimeZone('America/New_York');
  await click(slot(first));
  await click(`${panel} button`, '取消');
  await dismissFocus();
  await click(opener);
  await poll(async () => (await selected()) === second);
  assert.equal(await evaluate(`${query(`${panel} select`)}.value`), 'Asia/Shanghai');
  await key('Escape', 27);
  await dismissFocus();
  assert.equal(await evaluate(`${query(`${result} time`)}.dateTime`), second);

  await resize(320, 520);
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await click(opener);
  await poll(async () => (await selected()) === second);
  await setTimeZone('America/New_York');
  assert.equal(await evaluate(`getComputedStyle(${query(panel)}).animationName`), 'none');
  assert.equal(await evaluate(`getComputedStyle(${query(slot(second))}).transitionProperty`), 'none');
  assert.equal(await evaluate(`new Set([...${query(columns)}.children].map(section => section.getBoundingClientRect().top)).size`), 3);
  assert(await evaluate(`(() => {
    const button = ${query(confirmation)}, bounds = button.getBoundingClientRect();
    const content = ${query(columns)}, scrollable = content.scrollHeight > content.clientHeight;
    return scrollable && content.scrollWidth === content.clientWidth
      && bounds.left >= 0 && bounds.right <= innerWidth && bounds.top >= 0 && bounds.bottom <= innerHeight;
  })()`));
  await click(slot(second));
  await evaluate(`${query(columns)}.scrollTop = ${query(columns)}.scrollHeight`);
  await finishMotion();
  await screenshot('review-073-meeting-scheduler-narrow.png');

  const crossesMidnight = '2026-11-02T01:00:00Z';
  await click(slot(crossesMidnight));
  await setTimeZone('Asia/Shanghai');
  assert.equal(await selected(), crossesMidnight);
  assert.equal(await evaluate(`${query(day('2026-11-02'))}.closest('td').ariaSelected`), 'true');
  assert.match(await evaluate(`${query(slot(crossesMidnight))}.innerText`), /上午\s*9:00\s+UTC\+08:00/);
  await click(`${panel} button`, '取消');
  await dismissFocus();
  assert.equal(await evaluate(`${query(`${result} time`)}.dateTime`), second);
});
