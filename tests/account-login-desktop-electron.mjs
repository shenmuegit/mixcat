import assert from 'node:assert/strict';
import test from 'node:test';
import { projectDirectory } from '../src/core/paths.ts';
import { accountFixture } from './account-fixture.ts';
import { deferred } from './runtime-fixture.ts';
import { openFeedFixture } from './feed-electron-fixture.mjs';

test('051 and 082 keep native authorization feedback next to the desktop login button', async t => {
  const account = accountFixture();
  account.authenticated = false;
  const firstBrowser = deferred();
  const canceled = [];
  let starts = 0;
  let projectId;
  t.after(() => firstBrowser.resolve());
  const ui = await openFeedFixture(t, {
    subscribeApp: true,
    nativeFactory() { assert.fail('Changing account settings must not start a project session'); },
    async prepare(engine, fixture) {
      const { snapshot } = await engine.command({
        type: 'create_project', name: '账号设置验收', root: projectDirectory(fixture, 'project'),
      });
      projectId = snapshot.selected.project.id;
    },
    accountFactory(options) {
      const client = account.factory(options);
      const baseRpc = client.rpc;
      client.rpc = async (method, params) => {
        if (method === 'account/login/start') {
          const number = ++starts;
          if (number === 1) await firstBrowser.promise;
          return { loginId: `account-sample-${number}`, authUrl: 'https://auth.openai.com/fixture' };
        }
        if (method === 'account/login/cancel') { canceled.push(params.loginId); return { status: 'canceled' }; }
        return baseRpc(method, params);
      };
      return client;
    },
  });
  await ui.click('.icon-rail button[aria-label="设置"]');
  await ui.click('nav[aria-label="设置分区"] button', 'Codex 账号');
  const card = '.account-settings';
  const action = `${card} .account-access-login`;
  const read = expression => ui.evaluate(`(() => { const card = document.querySelector('${card}'); return ${expression}; })()`);
  const phase = value => ui.poll(() => read(`card.dataset.phase === '${value}'`));
  const actionBox = () => read("(() => { const box = card.querySelector('button').getBoundingClientRect(); return [box.left, box.top, box.width, box.height]; })()");
  const notify = (number, success) => account.options.onEvent({
    method: 'account/login/completed', params: { loginId: `account-sample-${number}`, success },
  });
  assert.equal(await read('card.getBoundingClientRect().width'), 400);
  assert.equal(await read('getComputedStyle(card).paddingTop'), '24px');
  assert.equal(await read("card.querySelector('button').getBoundingClientRect().height"), 36);
  assert.match(await read('card.innerText'), /尚未登录/);
  const initial = await actionBox();

  ui.rejectNext(command => command.type === 'login', Error('无法打开 Codex 授权页面，请重试。'));
  await ui.click(action);
  await ui.poll(() => read("card.querySelector('.account-access-status p').hasAttribute('data-error')"));
  assert.equal(await read("card.querySelector('.account-access-status p').textContent"), '无法打开 Codex 授权页面，请重试。');
  assert.equal(starts, 0);
  assert.deepEqual(await actionBox(), initial);

  await ui.click(action);
  await phase('opening');
  assert.equal(await read("card.querySelector('button').ariaDisabled"), 'true');
  assert.match(await read('card.innerText'), /正在打开浏览器.*正在打开授权/s);
  assert.deepEqual(await actionBox(), initial);
  await ui.evaluate(`document.querySelector('${action}').click()`);
  firstBrowser.resolve();
  await phase('waiting');
  assert.equal(starts, 1);
  assert.deepEqual(await actionBox(), initial);
  assert.match(await read('card.innerText'), /请在浏览器完成授权.*等待授权.*取消登录/s);
  await ui.screenshot('account-082-native-waiting.png');
  const cancel = `${card} .account-access-cancel`;
  await ui.click(cancel);
  await phase('idle');
  assert.deepEqual(canceled, ['account-sample-1']);
  assert.match(await read('card.innerText'), /已取消 Codex 登录/);
  assert.equal(await read("document.activeElement === card.querySelector('button')"), true);

  await ui.click(action);
  await phase('waiting');
  await ui.rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
  await ui.evaluate(`document.querySelector('${action}').focus()`);
  for (const type of ['keyDown', 'keyUp']) await ui.rpc('Input.dispatchKeyEvent', {
    type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9,
  });
  assert.equal(await ui.evaluate(`document.activeElement.matches('${cancel}')`), true);
  notify(2, false);
  await phase('idle');
  assert.equal(await ui.evaluate(`document.activeElement.matches('${action}')`), true);
  assert.match(await read('card.innerText'), /Codex 登录未完成.*登录 Codex/s);
  assert.deepEqual(await actionBox(), initial);
  assert.equal(await read("getComputedStyle(card.querySelector('.account-access-status p')).animationDuration"), '0.14s');

  await ui.rpc('Emulation.setDeviceMetricsOverride', { width: 880, height: 576, deviceScaleFactor: 1.25, mobile: false });
  await ui.rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await ui.evaluate("document.documentElement.dataset.theme = 'violet'");
  assert.equal(await read('card.getBoundingClientRect().right <= innerWidth && devicePixelRatio === 1.25'), true);
  assert.equal(await read("getComputedStyle(card.querySelector('.account-access-status p')).animationName"), 'none');
  const contrast = await read(`(() => {
    const button = getComputedStyle(card.querySelector('button'));
    const luminance = color => {
      const [red, green, blue] = color.match(/[0-9.]+/g).slice(0, 3).map(channel => {
        const value = Number(channel) / 255;
        return value <= .04045 ? value / 12.92 : Math.pow((value + .055) / 1.055, 2.4);
      });
      return .2126 * red + .7152 * green + .0722 * blue;
    };
    const values = [luminance(button.color), luminance(button.backgroundColor)].sort((a, b) => a - b);
    return (values[1] + .05) / (values[0] + .05);
  })()`);
  assert(contrast >= 4.5, `violet login button contrast was ${contrast}`);
  await ui.screenshot('account-082-native-retry-125.png');

  await ui.click(action);
  await phase('waiting');
  account.authenticated = true;
  notify(3, true);
  await phase('authenticated');
  assert.match(await read('card.innerText'), /shared@example\.invalid.*已登录/s);
  assert.equal(await read("card.querySelector('button').ariaDisabled"), 'true');
  assert.equal(await read("getComputedStyle(card.querySelector('.account-access-status p')).animationName"), 'none');
  const final = (await ui.engine.command({ type: 'snapshot' })).snapshot;
  assert.equal(final.selected.project.id, projectId);
  assert.equal(final.selected.tasks.length, 0);
  assert.equal(final.selected.nodes.every(node => !node.threadId), true);
  assert.equal(starts, 3);
});
