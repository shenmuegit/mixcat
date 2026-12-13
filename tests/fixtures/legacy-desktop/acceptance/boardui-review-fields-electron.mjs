import assert from 'node:assert/strict';
import test from 'node:test';
import { openBoarduiReviewFixture } from './boardui-review-electron-fixture.mjs';

test('desktop review number and time inputs apply fixture settings without side effects', async t => {
  const window = await openBoarduiReviewFixture(t, 'fields');
  const { evaluate, rpc, click, fill, poll, screenshot } = window;
  const value = selector => evaluate(`document.querySelector(${JSON.stringify(selector)})?.value`);
  const text = selector => evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent`);
  const disabled = selector => evaluate(`document.querySelector(${JSON.stringify(selector)})?.disabled`);
  const attribute = (selector, name) => evaluate(`document.querySelector(${JSON.stringify(selector)})?.getAttribute(${JSON.stringify(name)})`);
  const focused = selector => poll(() => evaluate(`document.activeElement?.matches(${JSON.stringify(selector)})`));
  const bounds = selector => evaluate(`(() => {
    const { width, height } = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
    return { width, height };
  })()`);
  const transition = selector => evaluate(`getComputedStyle(document.querySelector(${JSON.stringify(selector)})).transitionDuration`);

  async function go(hash) {
    await evaluate(`location.hash = ${JSON.stringify(hash)}`);
    await poll(() => evaluate(`location.hash === ${JSON.stringify(hash)} && document.activeElement === document.querySelector('main h1')`));
  }

  async function key(name, code, modifiers = 0) {
    for (const type of ['keyDown', 'keyUp']) {
      await rpc('Input.dispatchKeyEvent', {
        type, key: name, code: name, windowsVirtualKeyCode: code, modifiers,
        ...(type === 'keyDown' && name === 'Enter' ? { text: '\r' } : {}),
      });
    }
  }

  async function resize(width, height = 820) {
    await rpc('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await poll(() => evaluate(`innerWidth === ${width}`));
  }

  await rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });

  await t.test('029 uses whole quantities, explains each rejected value, and stops at both limits', async () => {
    await go('#/029/number-field');
    const field = 'main input[role=spinbutton]';
    const decrease = 'main button[aria-label="减少"]';
    const increase = 'main button[aria-label="增加"]';
    const apply = 'main button[type=submit]';
    const applied = 'main output[aria-label="已应用条数"]';
    const error = 'main [role=alert]';
    assert.equal(await value(field), '5', '029 should render the number sample and its initial value');
    assert.deepEqual(await bounds('.review-fields-number'), { width: 176, height: 36 });
    assert.deepEqual(await bounds(decrease), { width: 32, height: 32 });
    assert.deepEqual(await bounds(increase), { width: 32, height: 32 });
    assert.equal(await text(applied), '5 条');
    assert.match(await transition(decrease), /0\.12s/);

    for (const [input, reason] of [['', /请输入采集条数/], ['abc', /请输入整数/], ['0', /少于 1 条/], ['11', /超过 10 条/]]) {
      await fill(field, input);
      await click(apply);
      assert.equal(await value(field), input);
      assert.equal(await attribute(field, 'aria-invalid'), 'true');
      assert.match(await text(error), reason);
      assert.equal(await text(applied), '5 条');
    }
    await screenshot('review-029-number-field-invalid.png');

    await fill(field, '1');
    await key('Enter', 13);
    assert.equal(await text(applied), '1 条');
    assert.equal(await attribute(field, 'aria-invalid'), null);
    assert.equal(await disabled(decrease), true);
    assert.equal(await disabled(increase), false);
    await key('ArrowDown', 40);
    assert.equal(await value(field), '1');
    await key('ArrowUp', 38);
    assert.equal(await value(field), '2');
    assert.equal(await disabled(decrease), false);
    await click(decrease);
    assert.equal(await value(field), '1');
    assert.equal(await disabled(decrease), true);

    await fill(field, '10');
    await click(apply);
    assert.equal(await text(applied), '10 条');
    assert.equal(await disabled(decrease), false);
    assert.equal(await disabled(increase), true);
    await click(decrease);
    assert.equal(await value(field), '9');
    assert.equal(await disabled(increase), false);
    await click(increase);
    assert.equal(await value(field), '10');
    assert.equal(await disabled(increase), true);
    await click(field);
    await key('ArrowUp', 38);
    assert.equal(await value(field), '10');
    await key('ArrowDown', 40);
    assert.equal(await value(field), '9');
    assert.equal(await disabled(increase), false);
    assert.equal(await text(applied), '10 条');

    await resize(480);
    assert.equal(await evaluate("document.querySelector('main').scrollWidth <= document.querySelector('main').clientWidth"), true);
    await click(increase);
    await screenshot('review-029-number-field-narrow.png');
    await rpc('Emulation.clearDeviceMetricsOverride');
  });

  await t.test('030 saves daily and weekly local times, rejects 24:01, and restores the last saved plan', async () => {
    await go('#/030/time-field');
    const daily = 'main input[type=radio][value=daily]';
    const weekly = 'main input[type=radio][value=weekly]';
    const day = 'main select[aria-label="执行星期"]';
    const hour = 'main input[aria-label="小时"]';
    const minute = 'main input[aria-label="分钟"]';
    const zone = 'main select[aria-label="时区"]';
    const summary = 'main .review-fields-summary';
    const saved = 'main output[aria-label="已保存样例"]';
    const save = 'main button[type=submit]';
    const error = 'main [role=alert]';
    const savedDaily = '每日 09:05 Asia/Shanghai';
    const selectWeekly = async () => {
      await click('main label', '每周');
      await focused(weekly);
      assert.deepEqual(await evaluate(`[${JSON.stringify(daily)}, ${JSON.stringify(weekly)}].map(selector => {
        const mark = document.querySelector(selector).nextElementSibling.querySelector('svg');
        return mark && getComputedStyle(mark).visibility;
      })`), ['hidden', 'visible']);
      await key('Tab', 9);
      await focused(day);
      await key('End', 35);
      assert.equal(await value(day), '周日');
      await key('Tab', 9);
      await focused(hour);
      await key('Tab', 9);
      await focused(minute);
      await key('Tab', 9);
      await focused(zone);
      await key('Home', 36);
      await key('ArrowDown', 40);
      assert.equal(await value(zone), 'America/New_York');
    };

    assert.equal(await value(hour), '09', '030 should render separate editable hour and minute segments');
    assert.deepEqual(await bounds('.review-fields-time'), { width: 112, height: 36 });
    assert.match(await text(summary), /对话计划.*每日 08:30 Asia\/Shanghai/s);
    assert.equal(await value(day), undefined);
    assert.match(await transition(hour), /0\.1s/);

    await key('Tab', 9);
    await focused(daily);
    await key('Tab', 9);
    await focused(hour);
    await key('ArrowUp', 38);
    assert.equal(await value(hour), '10');
    await key('ArrowDown', 40);
    assert.equal(await value(hour), '09');
    await key('Tab', 9);
    await focused(minute);
    await key('Tab', 9, 8);
    await focused(hour);
    await key('ArrowRight', 39);
    await focused(minute);
    await key('ArrowLeft', 37);
    await focused(hour);
    await key('ArrowRight', 39);
    await key('ArrowDown', 40);
    assert.equal(await value(minute), '59');
    await key('ArrowUp', 38);
    assert.equal(await value(minute), '00');
    assert.equal(await value(hour), '09');
    await fill(minute, '05');
    await key('Enter', 13);
    assert.equal(await text(saved), savedDaily);
    await screenshot('review-030-time-field-daily.png');

    await selectWeekly();
    assert.deepEqual(await evaluate(`Array.from(document.querySelector(${JSON.stringify(day)}).options, option => [option.text, option.disabled])`),
      ['周一', '周二', '周三', '周四', '周五', '周六', '周日'].map(label => [label, false]));
    await fill(hour, '24');
    await fill(minute, '01');
    await click(save);
    await focused(hour);
    assert.equal(await attribute(hour, 'aria-invalid'), 'true');
    assert.match(await text(error), /小时.*00–23/);
    assert.equal(await text(saved), savedDaily);
    await screenshot('review-030-time-field-invalid.png');

    await click('main button', '取消');
    assert.equal(await value(day), undefined);
    assert.equal(await value(zone), 'Asia/Shanghai');
    assert.deepEqual([await value(hour), await value(minute)], ['09', '05']);
    assert.equal(await text(error), undefined);
    await selectWeekly();
    await fill(hour, '7');
    await click(save);
    const savedWeekly = '每周日 07:05 America/New_York';
    assert.equal(await text(saved), savedWeekly);
    assert.equal(await value(hour), '07');
    assert.match(await text(summary), /对话计划.*每日 08:30 Asia\/Shanghai/s);
    await click('main label', '每日');
    await fill(minute, '21');
    await click('main button', '取消');
    assert.equal(await value(day), '周日');
    assert.equal(await value(zone), 'America/New_York');
    assert.equal(await value(minute), '05');
    assert.equal(await text(saved), savedWeekly);

    await screenshot('review-030-time-field-weekly.png');
    await resize(480);
    assert.equal(await evaluate("document.querySelector('main').scrollWidth <= document.querySelector('main').clientWidth"), true);
    await click(minute);
    await screenshot('review-030-time-field-narrow.png');
    await click('.review-motion-control input');
    await poll(() => evaluate('document.documentElement.dataset.reducedMotion === "true"'));
    assert.equal(await transition(hour), '0s');
    await go('#/029/number-field');
    assert.equal(await transition('.review-fields-number'), '0s');
    assert.equal(await transition('main button[aria-label="减少"]'), '0s');
    await click('.review-motion-control input');
    await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await poll(() => evaluate('document.documentElement.dataset.reducedMotion === "true"'));
    assert.equal(await transition('.review-fields-number'), '0s');
    await go('#/030/time-field');
    assert.equal(await transition(minute), '0s');
    await rpc('Emulation.clearDeviceMetricsOverride');
  });

  assert.deepEqual(await evaluate(`performance.getEntriesByType('resource').map(entry => entry.name)
    .filter(name => !name.startsWith('mixcat-review://local/'))`), []);
});
