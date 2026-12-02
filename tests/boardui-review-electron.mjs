import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { projectDirectory } from '../src/core/paths.ts';
import { openRendererFixture } from './human-review-electron-fixture.mjs';

const root = resolve('.');
const reviewRoot = projectDirectory(root, '.runtime', 'boardui-review');
const published = join(reviewRoot, 'app');

test('the desktop review runs the current catalogue and its cases in isolation', async t => {
  const appPath = join(published, readFileSync(join(published, 'current'), 'utf8'));
  assert(existsSync(join(appPath, 'bundle-inputs.json')), 'Build the BoardUI review before running the desktop acceptance test.');
  const inputs = JSON.parse(readFileSync(join(appPath, 'bundle-inputs.json'), 'utf8'));
  assert.deepEqual(inputs.desktop.filter(path => path.startsWith('src/')), ['src/desktop/boardui-review.ts']);
  assert(inputs.renderer.filter(path => path.startsWith('src/')).every(path =>
    path.startsWith('src/renderer/boardui-review/') || path === 'src/renderer/Icon.tsx' || path === 'src/renderer/theme.css'));
  assert.deepEqual(new Set(inputs.desktopImports), new Set(['electron', 'node:fs', 'node:path']));
  assert.deepEqual(inputs.rendererImports, []);
  const fixture = mkdtempSync(join(reviewRoot, 'electron-'));
  const windowFiles = projectDirectory(fixture, 'app');
  for (const name of ['main.cjs', 'index.html', 'renderer.js', 'renderer.css']) {
    copyFileSync(join(appPath, name), join(windowFiles, name === 'main.cjs' ? 'review-entry.cjs' : name));
  }
  copyFileSync(join(root, 'tests/fixtures/boardui-review-audit.cjs'), join(windowFiles, 'main.cjs'));
  const externalState = join(mkdtempSync(join(reviewRoot, 'outside-')), 'project-state.json');
  writeFileSync(externalState, '{"value":"untouched"}');
  let networkCalls = 0;
  const network = createServer((_, response) => { networkCalls++; response.end('outside the review'); });
  network.listen(0, '127.0.0.1');
  await once(network, 'listening');
  t.after(() => { network.closeAllConnections(); return new Promise(done => network.close(done)); });
  const loopback = `http://127.0.0.1:${network.address().port}`;
  let window = await openRendererFixture(root, windowFiles);
  t.after(async () => {
    await window.close();
    console.log(JSON.stringify({ fixture, title: 'Mixcat 设计评审' }));
  });

  const evaluate = (...args) => window.evaluate(...args);
  const click = (selector, label) => window.click(selector, label);
  const poll = (check, attempts) => window.poll(check, attempts);
  const screenshot = name => window.screenshot(name);
  const key = async (key, windowsVirtualKeyCode) => {
    for (const type of ['keyDown', 'keyUp']) await window.rpc('Input.dispatchKeyEvent', { type, key, code: key === ' ' ? 'Space' : key, windowsVirtualKeyCode,
      ...(type === 'keyDown' && key === 'Enter' ? { text: '\r' } : {}) });
  };
  async function go(path) {
    await evaluate(`location.hash = ${JSON.stringify(path)}`);
    await poll(() => evaluate(`location.hash === ${JSON.stringify(path)} && document.activeElement === document.querySelector('main h1')`));
  }
  const mainText = () => evaluate('document.querySelector("main").innerText');
  const buttons = 'main button';
  const controls = '[aria-label="样例筛选"] button';
  const motion = 'input[type=checkbox]:is(.review-motion-control input)';
  await poll(() => evaluate("document.querySelectorAll('.review-catalogue a').length === 128"));
  await window.rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  assert.equal(await evaluate('document.title'), 'Mixcat 设计评审');
  const { default: electron } = await import('electron');
  const childEnvironment = { ...process.env, APPDATA: join(windowFiles, 'appdata'), LOCALAPPDATA: join(windowFiles, 'localappdata'),
    TEMP: join(windowFiles, 'tmp'), TMP: join(windowFiles, 'tmp') };
  delete childEnvironment.ELECTRON_RUN_AS_NODE;
  const duplicate = await promisify(execFile)(electron, [join(windowFiles, 'review-entry.cjs')], {
    cwd: windowFiles, windowsHide: true, timeout: 8000, env: childEnvironment,
  });
  assert.doesNotMatch(duplicate.stdout, /设计评审已就绪/);
  assert.equal(await evaluate('JSON.stringify([typeof window.mixcat, typeof window.require, typeof window.process])'), '["undefined","undefined","undefined"]');
  assert.equal(await evaluate("location.origin"), 'mixcat-review://local');
  assert.equal(await evaluate(`window.open(${JSON.stringify(loopback)})`), null);
  assert.equal(await evaluate(`fetch(${JSON.stringify(loopback)}).then(() => false, () => true)`), true);
  await window.fill('[aria-label="搜索设计"]', '059');
  assert.equal(await evaluate("document.querySelectorAll('.review-catalogue a').length"), 1);
  await click('.review-catalogue a', '059');
  await poll(() => evaluate("document.querySelector('main [role=status]')?.textContent.includes('待实现')"));
  assert.match(await mainText(), /技术验收/);
  await go('#/023/questionnaire');
  assert.match(await mainText(), /无法定位样例/);
  await window.fill('[aria-label="搜索设计"]', '');
  await click(controls, '有样例');
  assert.equal(await evaluate("document.querySelectorAll('.review-catalogue a').length"), 8);
  await evaluate(`(() => {
    const theme = document.querySelector('select[aria-label="主题"]');
    theme.value = 'violet'; theme.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await poll(() => evaluate("document.documentElement.dataset.theme === 'violet'"));
  await evaluate(`(() => {
    const theme = document.querySelector('select[aria-label="主题"]');
    theme.value = 'dark'; theme.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await poll(() => evaluate("document.documentElement.dataset.theme === 'dark'"));

  await go('#/023/meter');
  const meter = `document.querySelector('main [role=meter]')`;
  assert.equal(await evaluate(`document.getElementById(${meter}.getAttribute('aria-labelledby')).textContent`), '采集配额');
  assert.equal(await evaluate(meter+".getAttribute('aria-valuenow')"), '40');
  await click('main .boardui-usage__choices button:nth-child(2)');
  assert.equal(await evaluate(meter+".getAttribute('aria-valuenow')"), '0');
  await click(buttons, '未知上限');
  assert.equal(await evaluate(meter+" === null"), true);
  assert.match(await mainText(), /上限未提供/);
  await click(buttons, '120/100');
  assert.equal(await evaluate(meter+".getAttribute('aria-valuenow')"), '100');
  assert.match(await evaluate(meter+".getAttribute('aria-valuetext')"), /120 条，上限 100 条/);
  assert.match(await mainText(), /已超限/);
  await screenshot('review-023-meter.png');

  await go('#/097/agent-limits-card');
  assert.match(await mainText(), /820k\s*\/\s*1M.*token/);
  await click(buttons, '展开上下文');
  await click('main button[aria-label="展开消息成员"]');
  await screenshot('review-097-limits.png');
  await click(buttons, '节点 B');
  assert.match(await mainText(), /22k\s*token/);
  assert.match(await mainText(), /上限未提供/);
  assert.match(await mainText(), /周额度/);
  assert.match(await mainText(), /2026-12-07 00:00/);
  assert.doesNotMatch(await mainText(), /82%/);

  await go('#/043/checkbox-card');
  const cardInput = 'main input[type=checkbox]';
  assert.equal(await evaluate(`document.querySelectorAll('${cardInput}:checked').length`), 0);
  await click('main label', '项目文档检索');
  assert.equal(await evaluate(`document.querySelectorAll('${cardInput}:checked').length`), 1);
  await click('main label', '项目文档检索');
  await click('main label', '浏览器操作');
  assert.equal(await evaluate(`document.querySelectorAll('${cardInput}:checked').length`), 1);
  assert.doesNotMatch(await mainText(), /准备完成/);
  await screenshot('review-043-checkbox-card.png');
  const fileCheck = `document.querySelectorAll('${cardInput}')[2]`;
  await evaluate(`${fileCheck}.focus()`);
  await key(' ', 32);
  assert(await evaluate(`${fileCheck}.checked`));
  assert.doesNotMatch(await mainText(), /准备完成/);
  await click(buttons, '准备所选能力');
  await poll(async () => (await mainText()).includes('文件校对准备失败'));
  assert.match(await evaluate("document.querySelectorAll('main label.review-settings-capability')[1].textContent"), /已准备/);
  await click(buttons, '重试未完成项');
  await poll(async () => (await mainText()).includes('准备完成'));

  const preferences = [['#/046/switch', '显示辅助说明'], ['#/047/switch-card', '显示操作提示']];
  const savedPreferences = new Map();
  const preference = `document.querySelector('main [role=switch]')`;
  const checked = () => evaluate(`Boolean(${preference}.checked || ${preference}.getAttribute('aria-checked') === 'true')`);
  for (const [path, name] of preferences) {
    await go(path);
    const before = await checked();
    await evaluate(`${preference}.focus()`);
    await key(' ', 32);
    await poll(async () => (await mainText()).includes('已保存') && (await checked()) !== before);
    await click('main label', '模拟下次保存失败');
    if (name === '显示操作提示') await click('main .review-settings-switch-row', name);
    else await click('main [role=switch]');
    await poll(async () => (await mainText()).includes('保存失败') && (await checked()) !== before);
    await go('#/023/meter');
    await go(path);
    assert.equal(await checked(), !before, name + ' reads the prior confirmed preference');
    savedPreferences.set(path, !before);
    if (name === '显示辅助说明') await screenshot('review-046-switch.png');
    if (name === '显示操作提示') {
      await screenshot('review-047-switch-card.png');
      await click('main label', '辅助说明已启用');
      assert(await evaluate(`${preference}.disabled`));
      assert.match(await mainText(), /启用辅助说明后，可使用此设置/);
    }
  }

  await go('#/079/composer-loader');
  await window.rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
  await evaluate("window.dispatchEvent(new Event('focus'))");
  await click(buttons, '模拟运行');
  const runningComposer = '[data-testid=review-composer-420]';
  const narrowComposer = '[data-testid=review-composer-320]';
  await poll(() => evaluate(`document.querySelector('${runningComposer}').dataset.motion === 'running'`));
  assert(await evaluate(`document.querySelector('${narrowComposer}').dataset.motion !== 'running'`));
  assert.deepEqual(await evaluate("['420','320'].map(width => Math.round(document.querySelector('[data-testid=review-composer-'+width+']').getBoundingClientRect().width))"), [420, 320]);
  assert(await evaluate("document.querySelector('.review-composer-orbit rect').getTotalLength() > 0"));
  await screenshot('review-079-composer.png');
  await evaluate(`document.querySelector('${runningComposer} textarea').focus()`);
  await key('Tab', 9);
  assert(await evaluate(`document.activeElement.closest('${runningComposer}') && document.activeElement.textContent.includes('发送')`));
  await evaluate("Object.defineProperty(document, 'hidden', { configurable: true, value: true }); document.dispatchEvent(new Event('visibilitychange'))");
  await poll(() => evaluate(`document.querySelector('${runningComposer}').dataset.motion === 'static'`));
  await evaluate("delete document.hidden; document.dispatchEvent(new Event('visibilitychange'))");
  await evaluate(`document.querySelector('${narrowComposer} textarea').focus()`);
  await poll(() => evaluate(`document.querySelector('${runningComposer}').dataset.motion === 'static'`));
  await click(buttons, '模拟运行');
  await poll(() => evaluate(`document.querySelector('${narrowComposer}').dataset.motion === 'running'`));
  assert.equal(await evaluate(`document.querySelector('${runningComposer}').dataset.stage`), 'waiting');
  await screenshot('review-079-composer-narrow.png');
  await click(motion);
  await poll(() => evaluate(`document.querySelector('${narrowComposer}').dataset.motion === 'static'`));
  await click(buttons, '结束模拟');
  await click(motion);

  await go('#/098/questionnaire');
  await click('main label', '优先处理失败项');
  await click(buttons, '下一步');
  await poll(() => evaluate("document.activeElement.textContent.includes('需要补充哪些交付要求')"));
  assert.equal(await evaluate("document.querySelector('.review-question-page').dataset.direction"), 'next');
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.review-question-page')).animationDuration"), '0.16s');
  await window.fill('main textarea', '保留完整的失败原因。');
  await click(buttons, '上一步');
  assert(await evaluate("!!document.querySelector('main input[type=radio]:checked')"));
  await click(buttons, '下一步');
  assert.equal(await evaluate("document.querySelector('main textarea').value"), '保留完整的失败原因。');
  await delay(180);
  await screenshot('review-098-questionnaire.png');
  await click(motion);
  await click(buttons, '上一步');
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.review-question-page')).animationName"), 'none');
  await click(buttons, '下一步');
  await click(motion);
  await click(buttons, '提交回答');
  await poll(async () => (await mainText()).includes('已提交回答'));
  assert(await evaluate("[...document.querySelectorAll('main button')].find(button=>button.textContent.includes('提交回答')).disabled"));

  await go('#/074/agent-runtime');
  const actions = ['发送消息', '响应授权', '选取附件', '提交排期', '生成图像'];
  for (const [index, action] of actions.entries()) {
    await click(buttons, action);
    await poll(() => evaluate(`document.querySelectorAll('[aria-label="已收到的样例回执"] li').length === ${index + 1}`));
  }
  await screenshot('review-074-replay.png');
  await window.close();
  assert.deepEqual(JSON.parse(readFileSync(join(fixture, 'observed-calls.json'), 'utf8')),
    { watching: true, ipc: 0, externalReads: 0, externalWrites: 0, nativeProcesses: 0 });
  assert.equal(networkCalls, 0);
  assert.equal(readFileSync(externalState, 'utf8'), '{"value":"untouched"}');
  window = await openRendererFixture(root, windowFiles);
  await poll(() => evaluate("document.querySelectorAll('.review-catalogue a').length === 128"));
  for (const [path] of preferences) {
    await go(path);
    assert.equal(await checked(), savedPreferences.get(path));
  }
  await go('#/074/agent-runtime');
  assert.equal(await evaluate('document.querySelectorAll(\'[aria-label="已收到的样例回执"] li\').length'), 5);
  await click(buttons, '清除回执');
  assert.match(await mainText(), /等待样例操作/);
});
