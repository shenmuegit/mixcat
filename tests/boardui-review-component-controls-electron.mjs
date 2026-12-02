import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { openBoarduiReviewFixture } from './boardui-review-electron-fixture.mjs';

test('019, 033 and 066 run through the isolated review controls', async t => {
  const ui = await openBoarduiReviewFixture(t, 'component-controls');
  const text = selector => ui.evaluate(`document.querySelector(${JSON.stringify(selector)})?.innerText ?? ''`);
  const focus = selector => ui.evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);
  const active = selector => ui.evaluate(`document.activeElement.matches(${JSON.stringify(selector)})`);
  const key = async (key, windowsVirtualKeyCode) => {
    for (const type of ['keyDown', 'keyUp']) await ui.rpc('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode,
      ...(type === 'keyDown' && key === 'Enter' ? { text: '\r' } : {}) });
  };
  const resize = (width, deviceScaleFactor = 1) => ui.rpc('Emulation.setDeviceMetricsOverride', {
    width, height: 940, deviceScaleFactor, mobile: false,
  });
  const enter = async (hash, title) => {
    await ui.evaluate(`location.hash = ${JSON.stringify(hash)}`);
    await ui.poll(() => ui.evaluate(`document.querySelector('.review-entry-id')?.innerText.startsWith(${JSON.stringify(hash.slice(2, 5))})`));
    assert.equal(await text('main h1'), title);
  };
  await ui.poll(() => ui.evaluate("location.hash.startsWith('#/') && !!document.querySelector('.review-catalogue a')"));
  await ui.rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
  await ui.rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await resize(1100);

  await t.test('019 merges copies by message and holds the receipt while keyboard focus is inside it', async () => {
    await enter('#/019/toast', '节点会话复制反馈');
    const copy = index => `.review-copy-workspace button[aria-label="复制第 ${index} 条样例消息"]`;
    const count = () => ui.evaluate('document.querySelectorAll(".message-copy-notice-row").length');
    const close = '.message-copy-notice button[aria-label="关闭通知"]';
    for (let attempt = 0; attempt < 3; attempt++) await ui.click(copy(1));
    assert.equal(await count(), 1);
    assert.match(await text('.message-copy-notices'), /已复制/);
    await focus(close);
    await delay(5000);
    assert.equal(await count(), 1);
    await focus(copy(1));
    await ui.poll(() => count().then(value => value === 0), 110);

    for (let index = 1; index <= 4; index++) await ui.click(copy(index));
    assert.equal(await count(), 3);
    assert.equal(await ui.evaluate('document.querySelector(".message-copy-notice-row").dataset.messageId'), 'MSG-019-04');
    await ui.click('.review-motion-control input');
    await focus(close);
    await ui.screenshot('review-019-copy-stack.png');
    await key('Enter', 13);
    await ui.poll(() => count().then(value => value === 2));
    assert.equal(await active(copy(4)), true);
    await ui.click('.review-motion-control input');
  });

  await t.test('033 previews HSV and Hex changes, cancels without saving and keeps a transparent color after reopening', async () => {
    await enter('#/033/color-picker', '白板颜色选择');
    const trigger = '.review-color-trigger';
    const picker = '.review-color-popover';
    const board = '.review-color-board';
    const hex = `${picker} input[aria-invalid]`;
    const actualAlpha = `${picker} .review-color-slider:nth-of-type(2) input`;
    const shape = '.review-color-shape';
    const status = '.review-color-node-status';
    const style = selector => ui.evaluate(`getComputedStyle(document.querySelector(${JSON.stringify(selector)})).color`);
    const fillColor = () => ui.evaluate(`getComputedStyle(document.querySelector('${shape}')).backgroundColor`);
    const baseline = await fillColor();
    const baselineFailure = await style(status);
    await ui.click(trigger);
    assert.equal(await active(board), true);
    const boardLabel = () => ui.evaluate(`document.querySelector('${board}').getAttribute('aria-valuetext')`);
    const original = await boardLabel();
    await ui.click(board);
    assert.notEqual(await fillColor(), baseline);
    const pointed = await boardLabel();
    assert.notEqual(pointed, original);
    await key('ArrowLeft', 37);
    assert.notEqual(await boardLabel(), pointed);
    await ui.fill(hex, '#12345Z');
    assert.match(await text('.review-color-invalid'), /#RRGGBB/);
    assert.equal(await ui.evaluate('document.querySelector(".review-color-apply").disabled'), true);
    assert(await ui.evaluate(`getComputedStyle(document.querySelector('${hex}')).borderColor
      === getComputedStyle(document.querySelector('.review-color-invalid')).color`));
    await key('Escape', 27);
    assert.equal(await active(trigger), true);
    assert.equal(await fillColor(), baseline);

    await resize(320, 1.25);
    await ui.click('.review-motion-control input');
    await ui.click(trigger);
    assert.equal(await ui.evaluate(`document.querySelector('${picker}').getBoundingClientRect().width`), 248);
    await ui.fill(hex, '#0084A9');
    assert.equal(await fillColor(), 'rgb(0, 132, 169)');
    await focus(actualAlpha);
    await key('Home', 36);
    assert.equal(await fillColor(), 'rgba(0, 132, 169, 0)');
    assert.equal(await style(status), baselineFailure);
    assert.equal(await ui.evaluate(`getComputedStyle(document.querySelector('${picker}')).animationName`), 'none');
    await ui.screenshot('review-033-transparent-320.png');
    await ui.click('.review-color-apply');
    await ui.click(trigger);
    assert.equal(await ui.evaluate(`document.querySelector('${hex}').value`), '#0084A9');
    assert.equal(await ui.evaluate(`document.querySelector('${actualAlpha}').value`), '0');
    await focus(board); await key('Escape', 27);
    await ui.click('.review-motion-control input');
  });

  await t.test('066 pastes six positions, edits the last position and gives local validation feedback', async () => {
    await resize(320, 1.25);
    await enter('#/066/input-otp', '验证码输入');
    const fields = '.review-otp-slots input';
    const nth = index => `${fields}:nth-child(${index})`;
    const values = () => ui.evaluate(`Array.from(document.querySelectorAll('${fields}'), field => field.value).join('')`);
    await focus(nth(1));
    await ui.evaluate(`(() => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text', '012345');
      document.activeElement.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }));
    })()`);
    assert.equal(await values(), '012345');
    assert.equal(await active(nth(6)), true);
    await ui.click('.review-otp-verify');
    assert.match(await text('.review-otp-result'), /样例验证通过/);
    await focus(nth(6));
    await key('ArrowLeft', 37);
    assert.equal(await active(nth(5)), true);
    await key('ArrowRight', 39);
    await key('Backspace', 8);
    await ui.rpc('Input.insertText', { text: '9' });
    assert.equal(await values(), '012349');
    await ui.click('.review-otp-verify');
    assert.match(await text('.review-otp-result'), /不一致/);
    await ui.click('.review-otp-actions button', '清除');
    assert.equal(await active(nth(1)), true);
    await ui.click('.review-otp-verify');
    assert.match(await text('.review-otp-result'), /请输入 6 位数字/);
    assert.equal(await values(), '');
    const layout = await ui.evaluate(`Array.from(document.querySelectorAll('${fields}'), item => {
      const box = item.getBoundingClientRect();
      return [box.width, box.top, box.right <= innerWidth];
    })`);
    assert.ok(layout.every(box => box[0] === 40 && box[1] === layout[0][1] && box[2]));
    await ui.poll(() => ui.evaluate(`getComputedStyle(document.querySelector('${fields}')).borderColor
      === getComputedStyle(document.querySelector('.review-otp-result')).color`));
    await ui.screenshot('review-066-input-error-320.png');
  });
});
