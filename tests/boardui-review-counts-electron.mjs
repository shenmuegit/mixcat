import assert from 'node:assert/strict';
import test from 'node:test';
import { openBoarduiReviewFixture } from './boardui-review-electron-fixture.mjs';

test('012, 058 and 059 expose interactive counts in the isolated review window', async t => {
  const ui = await openBoarduiReviewFixture(t, 'counts');
  const motion = '.review-motion-control input';
  const activate = selector => ui.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const openCase = async hash => {
    await ui.evaluate(`location.hash = ${JSON.stringify(hash)}`);
    await ui.poll(() => ui.evaluate(`document.querySelector('.review-entry-id')?.textContent.startsWith(${JSON.stringify(hash.slice(2, 5))})`));
    assert.equal(await ui.evaluate("!!document.querySelector('main .review-case-content')"), true, `${hash} opens an interactive case`);
  };
  await ui.poll(() => ui.evaluate("!!document.querySelector('.review-catalogue a')"));
  await ui.rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });

  await t.test('012 starts from the current reading, settles at 320 ms and keeps the task count immediate', async () => {
    await openCase('#/012/use-count-up');
    const read = () => ui.evaluate(`[
      document.querySelector('.review-count-trend-value').textContent,
      document.querySelector('.review-count-critical-value').textContent,
    ].map(Number)`);
    const setTarget = value => activate(`.review-count-controls button[value="${value}"]`);
    // Step the browser's animation clock so rapid input and frame cancellation are reproducible.
    await ui.evaluate(`(() => {
      const request = window.requestAnimationFrame, cancel = window.cancelAnimationFrame;
      const callbacks = new Map();
      let sequence = 0;
      window.requestAnimationFrame = callback => {
        const handle = ++sequence;
        callbacks.set(handle, callback);
        return handle;
      };
      window.cancelAnimationFrame = handle => callbacks.delete(handle);
      window.reviewFrameClock = {
        tick(time) {
          const handles = [...callbacks.keys()];
          for (const handle of handles) {
            const callback = callbacks.get(handle);
            callbacks.delete(handle);
            callback?.(time);
          }
        },
        pending: () => callbacks.size,
        restore() {
          window.requestAnimationFrame = request;
          window.cancelAnimationFrame = cancel;
          delete window.reviewFrameClock;
        },
      };
    })()`);
    const tick = time => ui.evaluate(`window.reviewFrameClock.tick(${time})`);
    const pending = () => ui.evaluate('window.reviewFrameClock.pending()');
    try {
      assert.deepEqual(await read(), [9, 9]);
      await setTarget(12);
      assert.deepEqual(await read(), [9, 12]);
      assert.equal(await pending(), 1);
      await tick(0);
      await tick(80);
      await ui.poll(async () => (await read())[0] === 11);
      await ui.screenshot('counts-012-transition.png');

      await setTarget(24);
      assert.deepEqual(await read(), [11, 24]);
      assert.equal(await pending(), 1);
      await tick(80);
      await tick(120);
      await ui.poll(async () => (await read())[0] === 15);
      await tick(399);
      assert.equal(await pending(), 1);
      await tick(400);
      await ui.poll(async () => (await read())[0] === 24);
      assert.equal(await pending(), 0);

      await setTarget(9);
      assert.deepEqual(await read(), [24, 9]);
      await activate(motion);
      assert.deepEqual(await read(), [9, 9]);
      assert.equal(await pending(), 0);
      await setTarget(12);
      assert.deepEqual(await read(), [12, 12]);
      assert.equal(await pending(), 0);
      await ui.screenshot('counts-012-reduced-motion.png');

      await activate(motion);
      await setTarget(24);
      assert.equal(await pending(), 1);
      await openCase('#/058/counter');
      assert.equal(await pending(), 0);
    } finally {
      await ui.evaluate('window.reviewFrameClock.restore()');
    }
  });

  await t.test('058 and 059 show one stable marker and expose the full count under both names', async () => {
    const inspect = () => ui.evaluate(`(() => {
      const chips = document.querySelectorAll('main .review-inbox-count');
      const chip = chips[0];
      const style = getComputedStyle(chip);
      return { count: chips.length, text: chip.textContent, hidden: chip.getAttribute('aria-hidden'),
        width: chip.getBoundingClientRect().width, fontSize: style.fontSize, lineHeight: style.lineHeight,
        numbers: style.fontVariantNumeric, background: style.backgroundColor, color: style.color };
    })()`);
    const samples = {};
    await ui.rpc('Emulation.setDeviceMetricsOverride', { width: 360, height: 760, deviceScaleFactor: 1.25, mobile: false });
    for (const [hash, name] of [['#/058/counter', '058'], ['#/059/badge', '059']]) {
      await openCase(hash);
      if (name === '059') await ui.click(motion);
      const states = [];
      for (const [count, action] of [[0], [1, '新增一项'], [128, '载入积压'], [0, '清空']]) {
        if (action) await ui.click('.review-count-controls button', action);
        const marker = await inspect();
        assert.equal(marker.count, 1);
        assert.equal(marker.text, count === 128 ? '99+' : String(count));
        assert.equal(marker.hidden, 'true');
        assert.equal(marker.width, 30);
        assert.equal(marker.fontSize, '12px');
        assert.equal(marker.lineHeight, '16px');
        assert.equal(marker.numbers, 'tabular-nums');
        const { nodes } = await ui.rpc('Accessibility.getFullAXTree');
        assert.equal(nodes.filter(node => node.role?.value === 'status' && node.name?.value === `待核对 ${count}`).length, 1);
        assert(!nodes.some(node => node.name?.value === '99+'));
        states.push(marker);
        if (count === 128) await ui.screenshot(`counts-${name}-overflow-360.png`);
      }
      samples[name] = states;
    }
    assert.deepEqual(samples['058'], samples['059']);
  });
});
