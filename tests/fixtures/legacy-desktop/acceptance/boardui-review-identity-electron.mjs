import assert from 'node:assert/strict';
import test from 'node:test';
import { openBoarduiReviewFixture } from './boardui-review-electron-fixture.mjs';

test('014 and 118 reuse Mixcat identities in the review window across themes and widths', async t => {
  const ui = await openBoarduiReviewFixture(t, 'node-identity');
  const logo = '.review-title-line .pixel-cat';
  const theme = 'select[aria-label="主题"]';
  const setTheme = value => ui.evaluate(`(() => {
    const select = document.querySelector('${theme}');
    select.value = '${value}';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await ui.poll(() => ui.evaluate("location.hash.startsWith('#/') && document.querySelector('.review-toolbar') !== null"));

  await t.test('014 reserves a fixed 20 px in the review title for the Mixcat logo', async () => {
    const path = await ui.evaluate(`document.querySelector('${logo} path')?.getAttribute('d')`);
    assert.match(path ?? '', /^M1 1h4v2h6/);
    let sameBox;
    for (const value of ['light', 'dark', 'violet']) {
      await setTheme(value);
      await ui.poll(() => ui.evaluate(`document.documentElement.dataset.theme === '${value}'`));
      const box = await ui.evaluate(`(() => {
        const mark = document.querySelector('${logo}');
        const { left, top, width, height } = mark.getBoundingClientRect();
        return [left, top, width, height, mark.closest('a,button') === null, mark.getAnimations().length];
      })()`);
      assert.deepEqual(box.slice(2), [20, 20, true, 0]);
      assert.deepEqual(box, sameBox ?? box);
      sameBox = box;
    }
  });

  await t.test('118 gives same-name nodes stable shapes and announces their exact identity', async () => {
    await ui.evaluate("location.hash = '#/118/agent-avatar'");
    await ui.poll(() => ui.evaluate("document.querySelector('.review-entry-id')?.innerText.startsWith('118')"));
    assert.equal(await ui.evaluate("document.querySelector('main h1').innerText"), '节点身份图标');
    const identities = async () => ui.evaluate(`Array.from(document.querySelectorAll('main .node-avatar'), item => [
      item.dataset.shape, item.innerText, item.getBoundingClientRect().width
    ])`);
    const first = await identities();
    assert.equal(first.length, 6);
    assert.equal(new Set(first.slice(0, 3).map(item => item[0])).size, 3);
    assert.deepEqual(first.slice(0, 3).map(item => item[2]), [32, 32, 32]);
    assert.deepEqual(first.slice(3).map(item => item[2]), [24, 24, 24]);
    assert.match(await ui.evaluate("document.querySelector('main').innerText"), /node-01.*node-03.*已移除/s);
    await ui.rpc('Emulation.setDeviceMetricsOverride', { width: 390, height: 900, deviceScaleFactor: 1.25, mobile: false });
    await ui.click('.review-motion-control input');
    assert.deepEqual(await identities(), first);
    assert.equal(await ui.evaluate("document.querySelector('main').scrollWidth === document.querySelector('main').clientWidth"), true);
    assert.equal(await ui.evaluate("document.querySelector('main').getAnimations({ subtree: true }).length"), 0);
    await ui.screenshot('review-118-node-identity-narrow.png');
  });
});
