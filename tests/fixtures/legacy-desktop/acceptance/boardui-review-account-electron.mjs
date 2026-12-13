import assert from 'node:assert/strict';
import test from 'node:test';
import { openBoarduiReviewFixture } from './boardui-review-electron-fixture.mjs';

test('051 demonstrates provider buttons and authorization feedback without making an authorization request', async t => {
  const ui = await openBoarduiReviewFixture(t, 'account-preview');
  const href = '#/051/social-button';
  const card = 'main .account-access';
  const action = `${card} .account-access-login`;
  const text = () => ui.evaluate(`document.querySelector('${card}').innerText`);
  const width = () => ui.evaluate(`document.querySelector('${action}').getBoundingClientRect().width`);
  const activity = () => ui.evaluate(`({
    resources: performance.getEntriesByType('resource').map(entry => entry.name),
    local: Object.entries(localStorage), session: Object.entries(sessionStorage)
  })`);
  await ui.poll(() => ui.evaluate("location.hash.startsWith('#/') && !!document.querySelector('main h1')"));
  await ui.rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
  await ui.evaluate(`location.hash = '${href}'`);
  await ui.poll(() => ui.evaluate("document.querySelector('main h1')?.textContent === '授权按钮样例'"));
  const before = await activity();
  const buttonWidth = await width();
  assert.match(await text(), /尚未登录.*登录 Codex/s);
  await ui.click(action);
  assert.match(await text(), /等待授权/);
  assert.equal(await width(), buttonWidth);
  await ui.screenshot('review-051-codex-waiting.png');
  await ui.click('main button', '模拟授权失败');
  assert.match(await text(), /样例授权未完成.*登录 Codex/s);
  assert.equal(await width(), buttonWidth);

  await ui.click('main button', '示例提供方');
  assert.match(await text(), /示例提供方账号.*尚未登录/s);
  await ui.rpc('Emulation.setDeviceMetricsOverride', { width: 320, height: 960, deviceScaleFactor: 1, mobile: false });
  await ui.click('.review-motion-control input');
  await ui.evaluate(`document.querySelector('${action}').focus()`);
  assert.equal(await ui.evaluate(`document.activeElement.matches('${action}')`), true);
  for (const type of ['keyDown', 'keyUp']) await ui.rpc('Input.dispatchKeyEvent', {
    type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13,
    ...(type === 'keyDown' ? { text: '\r' } : {}),
  });
  await ui.poll(() => ui.evaluate(`document.querySelector('${card}').dataset.phase === 'waiting'`));
  assert.match(await text(), /等待授权/);
  assert.equal(await ui.evaluate("getComputedStyle(document.querySelector('.account-access-status p')).animationName"), 'none');
  await ui.click('main button', '模拟授权成功');
  assert.match(await text(), /样例账号已授权.*已登录/s);
  assert.equal(await ui.evaluate(`document.querySelector('${card}').getBoundingClientRect().right <= innerWidth`), true);
  assert.deepEqual(await activity(), before);
  await ui.screenshot('review-051-provider-320.png');
});
