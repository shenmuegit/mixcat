import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { projectDirectory } from '../src/core/paths.ts';
import { openRendererFixture } from './human-review-electron-fixture.mjs';

const root = resolve('.');
const reviewRoot = projectDirectory(root, '.runtime', 'boardui-review');
const published = join(reviewRoot, 'app');

test('local execution results can be filtered by calendar date in the desktop review', async t => {
  const appPath = join(published, readFileSync(join(published, 'current'), 'utf8'));
  const fixture = mkdtempSync(join(reviewRoot, 'dates-electron-'));
  const app = projectDirectory(fixture, 'app');
  for (const name of ['main.cjs', 'index.html', 'renderer.js', 'renderer.css']) {
    copyFileSync(join(appPath, name), join(app, name === 'main.cjs' ? 'review-entry.cjs' : name));
  }
  copyFileSync(join(root, 'tests/fixtures/boardui-review-audit.cjs'), join(app, 'main.cjs'));
  const window = await openRendererFixture(root, app);
  t.after(async () => {
    await window.close();
    console.log(JSON.stringify({ fixture }));
    assert.deepEqual(JSON.parse(readFileSync(join(fixture, 'observed-calls.json'), 'utf8')), {
      watching: true, ipc: 0, externalReads: 0, externalWrites: 0, nativeProcesses: 0,
    });
  });

  const { evaluate, rpc, click, poll, screenshot } = window;
  const day = date => `main [role=grid] button[aria-label="${date}"]`;
  const dayFocus = date => poll(() => evaluate(`document.activeElement?.matches(${JSON.stringify(day(date))})`));
  const visibleResults = () => evaluate('document.querySelector(\'[aria-label="样例执行结果"]\')?.innerText ?? ""');
  async function go(hash) {
    await evaluate(`location.hash = ${JSON.stringify(hash)}`);
    await poll(() => evaluate(`location.hash === ${JSON.stringify(hash)} && document.activeElement === document.querySelector('main h1')`));
  }
  async function key(name, code) {
    for (const type of ['keyDown', 'keyUp']) {
      await rpc('Input.dispatchKeyEvent', {
        type, key: name, code: name, windowsVirtualKeyCode: code,
        ...(type === 'keyDown' && name === 'Enter' ? { text: '\r' } : {}),
      });
    }
  }
  const resize = (width, height = 768) => rpc('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor: 1, mobile: false,
  });
  await rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });

  await t.test('032 moves focus across the year and distinguishes empty, disabled and retryable days', async () => {
    await go('#/032/date-calendar');
    const selected = () => evaluate('document.querySelector(\'[aria-label="已选日期"]\')?.textContent');
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(day('2026-12-31'))})?.getAttribute('aria-current')`), 'date');
    assert.equal(await evaluate("document.querySelectorAll('main [role=grid] button[tabindex=\"0\"]').length"), 1);
    await key('Tab', 9);
    await key('Tab', 9);
    await key('Tab', 9);
    await dayFocus('2026-12-31');
    await key('ArrowRight', 39);
    await dayFocus('2027-01-01');
    await key('Enter', 13);
    assert.equal(await selected(), '2027-01-01');
    assert.match(await visibleResults(), /新年零时采集/);
    assert.doesNotMatch(await visibleResults(), /午夜前采集/);
    assert.match(await evaluate("document.querySelector('main').innerText"), /Asia\/Shanghai/);
    await key('ArrowDown', 40);
    const unavailable = `main [role=grid] button[aria-label^="2027-01-08"][aria-disabled=true]`;
    assert(await evaluate(`document.activeElement?.matches(${JSON.stringify(unavailable)})`));
    assert.match(await evaluate(`document.querySelector(${JSON.stringify(unavailable)}).ariaLabel`), /不可选/);
    await key('Enter', 13);
    assert.equal(await selected(), '2027-01-01');
    await key('ArrowUp', 38);
    await dayFocus('2027-01-01');
    await key('ArrowLeft', 37);
    await dayFocus('2026-12-31');
    await key('ArrowRight', 39);
    await key('ArrowRight', 39);
    await key('Enter', 13);
    assert.match(await visibleResults(), /此日期没有执行结果/);
    await key('ArrowRight', 39);
    await key('Enter', 13);
    assert.match(await visibleResults(), /读取执行结果失败/);
    assert.doesNotMatch(await visibleResults(), /没有执行结果/);
    await click('main button', '重试');
    assert.match(await visibleResults(), /重试后补齐的采集/);
    await click('main button', '清除日期');
    assert.equal(await selected(), '全部日期');
    assert.match(await visibleResults(), /午夜前采集/);
    const widths = () => evaluate(`Array.from(document.querySelector('main [role=grid] tr').cells, cell => cell.getBoundingClientRect().width)`);
    await resize(320);
    await poll(() => evaluate('innerWidth === 320'));
    const columns = await widths();
    const fitsViewport = await evaluate("document.querySelector('main [role=grid]').getBoundingClientRect().right <= innerWidth");
    const calendarWidth = await evaluate("document.querySelector('.review-date-inline').getBoundingClientRect().width");
    await rpc('Emulation.clearDeviceMetricsOverride');
    assert.equal(columns.length, 7);
    assert(columns.every(width => width >= 32 && Math.abs(width - columns[0]) < 1));
    assert(fitsViewport);
    assert(calendarWidth >= 296 && calendarWidth <= 320, `inline calendar width is ${calendarWidth}px`);
    await go('#/071/date-picker');
    await go('#/032/date-calendar');
    await click(day('2026-12-31'));
    await screenshot('review-032-inline-date-calendar.png');
  });

  await t.test('071 applies Shanghai calendar days and restores the confirmed date on dismissal', async () => {
    await go('#/071/date-picker');
    const trigger = 'main button[aria-haspopup="dialog"]';
    const dialog = 'main [role=dialog][aria-label="单日筛选"]';
    const field = `${dialog} input[aria-label="单日日期"]`;
    const triggerText = () => evaluate(`document.querySelector(${JSON.stringify(trigger)})?.textContent`);
    const isOpen = () => evaluate(`document.querySelector(${JSON.stringify(dialog)})?.matches(':popover-open')`);
    const open = async () => {
      await click(trigger);
      await poll(isOpen);
      await poll(() => evaluate(`!!document.querySelector(${JSON.stringify(field)})`));
    };
    const closedWithFocus = () => poll(() => evaluate(`
      !document.querySelector(${JSON.stringify(dialog)})?.matches(':popover-open')
      && document.activeElement.matches(${JSON.stringify(trigger)})`));

    assert.match(await visibleResults(), /归档前采集/);
    await open();
    await dayFocus('2026-12-31');
    const placement = await evaluate(`(() => {
      const button = document.querySelector(${JSON.stringify(trigger)}).getBoundingClientRect();
      const panel = document.querySelector(${JSON.stringify(dialog)}).getBoundingClientRect();
      return { horizontal: panel.left - button.left, vertical: panel.top - button.bottom, width: panel.width };
    })()`);
    assert(Math.abs(placement.horizontal) <= 1 && placement.vertical >= 0 && placement.vertical <= 12);
    assert(placement.width >= 296 && placement.width <= 326);
    assert.equal(await evaluate(`getComputedStyle(document.querySelector(${JSON.stringify(dialog)})).animationDuration`), '0.15s');
    await key('Enter', 13);
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(field)}).value`), '2026-12-31');
    assert.match(await visibleResults(), /新年零时采集/);
    await click(`${dialog} button`, '应用');
    await closedWithFocus();
    assert.match(await triggerText(), /2026-12-31/);
    assert.match(await visibleResults(), /2026-12-31 00:00 GMT\+8/);
    assert.match(await visibleResults(), /2026-12-31 23:59 GMT\+8/);
    assert.doesNotMatch(await visibleResults(), /归档前采集|新年零时采集/);

    await open();
    await evaluate(`Promise.all(document.querySelector(${JSON.stringify(dialog)}).getAnimations().map(animation => animation.finished))`);
    await screenshot('review-071-single-date-picker.png');
    await window.fill(field, '2026-02-30');
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(field)}).value`), '2026-02-30');
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(field)}).getAttribute('aria-invalid')`), 'true');
    assert.match(await evaluate(`document.querySelector(${JSON.stringify(dialog)}).innerText`), /有效日期/);
    assert(await evaluate(`document.querySelector(${JSON.stringify(dialog + ' button[type=submit]')}).disabled`));
    await key('Escape', 27);
    await closedWithFocus();
    assert.match(await triggerText(), /2026-12-31/);
    await open();
    await click(`${dialog} button`, '清除');
    assert.match(await triggerText(), /2026-12-31/);
    await click(`${dialog} button`, '取消');
    await closedWithFocus();
    assert.match(await triggerText(), /2026-12-31/);
    await open();
    await click(`${dialog} button`, '清除');
    await click(`${dialog} button`, '应用');
    await closedWithFocus();
    assert.match(await triggerText(), /全部日期/);
    assert.match(await visibleResults(), /新年零时采集/);

    const motionControl = '.review-motion-control input';
    await click(motionControl);
    await open();
    const animation = () => evaluate(`getComputedStyle(document.querySelector(${JSON.stringify(dialog)})).animationName`);
    const colorMotion = () => evaluate(`getComputedStyle(document.querySelector(${JSON.stringify(day('2026-12-31'))})).transitionDuration`);
    assert.equal(await animation(), 'none');
    assert.equal(await colorMotion(), '0s');
    await key('Escape', 27);
    await closedWithFocus();
    await click(motionControl);
    await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await open();
    assert.equal(await animation(), 'none');
    assert.equal(await colorMotion(), '0s');
    await key('Escape', 27);
    await closedWithFocus();
    await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  });

  await t.test('072 filters an inclusive cross-month New York range through a DST change', async () => {
    await go('#/072/date-range-picker');
    const trigger = 'main button[aria-haspopup="dialog"]';
    const dialog = 'main [role=dialog][aria-label="日期区间"]';
    const start = `${dialog} input[aria-label="开始日期"]`;
    const end = `${dialog} input[aria-label="结束日期"]`;
    const summary = () => evaluate(`document.querySelector(${JSON.stringify(trigger)})?.textContent`);
    const fields = () => evaluate(`[${JSON.stringify(start)}, ${JSON.stringify(end)}].map(selector => document.querySelector(selector).value)`);
    const months = () => evaluate(`Array.from(document.querySelectorAll(${JSON.stringify(dialog + ' [role=grid]')}), grid => grid.ariaLabel)`);
    const animate = () => evaluate(`Promise.all(document.querySelector(${JSON.stringify(dialog)}).getAnimations().map(animation => animation.finished))`);
    const open = async () => {
      await click(trigger);
      await poll(() => evaluate(`!!document.querySelector(${JSON.stringify(start)})`));
    };
    const closedWithFocus = () => poll(() => evaluate(`
      !document.querySelector(${JSON.stringify(dialog)})?.matches(':popover-open')
      && document.activeElement.matches(${JSON.stringify(trigger)})`));
    const februaryMarch = ['2026 年 2 月日历', '2026 年 3 月日历'];

    assert.match(await visibleResults(), /次日零时采集/);
    await open();
    await dayFocus('2026-03-08');
    await poll(async () => (await months()).length === 2);
    assert.deepEqual(await months(), ['2026 年 3 月日历', '2026 年 4 月日历']);
    assert.match(await evaluate(`document.querySelector(${JSON.stringify(dialog)}).innerText`), /America\/New_York.*样例日期 2026-03-08/s);
    await click(`${dialog} button[aria-label="上个月"]`);
    assert.deepEqual(await months(), februaryMarch);
    await click(day('2026-02-28'));
    await click(day('2026-03-08'));
    assert.deepEqual(await fields(), ['2026-02-28', '2026-03-08']);
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(day('2026-03-05'))}).closest('td').ariaSelected`), 'true');
    assert.match(await visibleResults(), /次日零时采集/);
    await click(`${dialog} button`, '应用');
    await closedWithFocus();
    assert.match(await summary(), /2026-02-28.*2026-03-08/);
    const results = await visibleResults();
    assert.match(results, /2026-02-28 00:00 GMT-5/);
    assert.match(results, /2026-03-08 01:59 GMT-5/);
    assert.match(results, /2026-03-08 03:00 GMT-4/);
    assert.match(results, /2026-03-08 23:59 GMT-4/);
    assert.doesNotMatch(results, /起始日前采集|次日零时采集/);

    await open();
    assert.deepEqual(await fields(), ['2026-02-28', '2026-03-08']);
    await animate();
    await screenshot('review-072-date-range-picker.png');
    await evaluate(`document.querySelector(${JSON.stringify(day('2026-03-07'))}).focus()`);
    await key('ArrowRight', 39);
    await dayFocus('2026-03-08');
    for (const theme of ['dark', 'light', 'violet', 'dark']) {
      await evaluate(`(() => {
        const input = document.querySelector('select[aria-label="主题"]');
        input.value = ${JSON.stringify(theme)};
        input.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await poll(() => evaluate(`document.documentElement.dataset.theme === ${JSON.stringify(theme)}`));
      await evaluate('Promise.all(document.activeElement.getAnimations().map(animation => animation.finished))');
      const endpoint = await evaluate(`(() => {
        const button = document.activeElement, style = getComputedStyle(button);
        return { visible: button.matches(':focus-visible'), outline: style.outlineColor, text: style.color, fill: style.backgroundColor };
      })()`);
      assert.equal(endpoint.visible, true);
      assert.notEqual(endpoint.outline, endpoint.fill, `the focused range endpoint has a separate outline in ${theme}`);
      assert.equal(endpoint.outline, endpoint.text);
    }
    await window.fill(start, '2026-03-09');
    assert.deepEqual(await fields(), ['2026-03-09', '2026-03-08']);
    assert.match(await evaluate(`document.querySelector(${JSON.stringify(dialog)}).innerText`), /结束日期不得早于开始日期/);
    assert(await evaluate(`document.querySelector(${JSON.stringify(dialog + ' button[type=submit]')}).disabled`));
    assert.equal(await visibleResults(), results);
    await click(`${dialog} button`, '取消');
    await closedWithFocus();
    await open();
    assert.deepEqual(await fields(), ['2026-02-28', '2026-03-08']);
    await click(`${dialog} button`, '过去 7 天');
    assert.deepEqual(await fields(), ['2026-03-02', '2026-03-08']);
    await click(`${dialog} button`, '本月');
    assert.deepEqual(await fields(), ['2026-03-01', '2026-03-31']);
    await key('Escape', 27);
    await closedWithFocus();
    assert.equal(await visibleResults(), results);

    await open();
    await resize(390, 860);
    await poll(async () => (await months()).length === 1);
    assert.deepEqual(await months(), ['2026 年 2 月日历']);
    assert(await evaluate(`(() => {
      const panel = document.querySelector(${JSON.stringify(dialog)});
      const bounds = panel.getBoundingClientRect();
      const footerVisible = [...panel.querySelectorAll('input, button[type=submit]')].every(control => {
        const controlBounds = control.getBoundingClientRect();
        return controlBounds.top >= bounds.top && controlBounds.bottom <= bounds.bottom;
      });
      return bounds.left >= 0 && bounds.right <= innerWidth && bounds.bottom <= innerHeight && footerVisible;
    })()`));
    assert.deepEqual(await fields(), ['2026-02-28', '2026-03-08']);
    await dayFocus('2026-02-28');
    await animate();
    await screenshot('review-072-date-range-narrow.png');
    await window.fill(start, '2026-03-08');
    await click(`${dialog} button`, '应用');
    await closedWithFocus();
    assert.match(await visibleResults(), /2026-03-08 23:59 GMT-4/);
    assert.doesNotMatch(await visibleResults(), /月末零时采集|次日零时采集/);
    await rpc('Emulation.clearDeviceMetricsOverride');
  });
});
