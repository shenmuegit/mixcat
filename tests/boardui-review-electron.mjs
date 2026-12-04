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
    path.startsWith('src/renderer/boardui-review/') || ['src/renderer/Icon.tsx', 'src/renderer/theme.css', 'src/renderer/Dialog.tsx',
      'src/renderer/ImageAttachmentPreview.tsx', 'src/renderer/ImageAttachmentPreview.css',
      'src/renderer/AccountAccessCard.tsx', 'src/renderer/AccountAccessCard.css',
      'src/renderer/NodeAvatar.tsx', 'src/renderer/NodeAvatar.css', 'src/renderer/ConversationProcess.tsx',
      'src/renderer/workspace-disclosure.ts', 'src/shared/native-records.ts',
      'src/renderer/CopyNoticeStack.tsx', 'src/renderer/CopyNoticeStack.css', 'src/renderer/PixelIcon.tsx',
      'src/renderer/ReviewCount.tsx', 'src/renderer/ReviewCount.css'].includes(path)));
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
  const key = async (key, windowsVirtualKeyCode, modifiers = 0) => {
    for (const type of ['keyDown', 'keyUp']) await window.rpc('Input.dispatchKeyEvent', { type, key, code: key === ' ' ? 'Space' : key, windowsVirtualKeyCode, modifiers,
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
  await poll(() => evaluate("location.hash === '#/059/badge' && document.querySelector('main h1') === document.activeElement"));
  assert.match(await mainText(), /技术验收/);
  assert(await evaluate("!!document.querySelector('main .review-case-content')"), '059 opens its interactive counter compatibility sample');
  await go('#/008/cx');
  assert.match(await mainText(), /此编号的评审样例待实现/);
  await go('#/023/questionnaire');
  assert.match(await mainText(), /无法定位样例/);
  await window.fill('[aria-label="搜索设计"]', '');
  await click(controls, '有样例');
  assert.equal(await evaluate("document.querySelectorAll('.review-catalogue a').length"), 65);
  const engineeringNumbers = ['002', '003', '004', '012', '059', '074'];
  assert.deepEqual(await evaluate(`(() => {
    const section = Array.from(document.querySelectorAll('.review-catalogue section')).find(group =>
      group.querySelector('h2')?.textContent === '技术与兼容');
    return Array.from(section?.querySelectorAll('a') ?? [], anchor => anchor.hash.slice(2, 5));
  })()`), engineeringNumbers);
  const metricNumbers = ['051', '086', '087', '088', '090', '100', '101', '102', '103', '104', '105', '106', '107',
    '108', '109', '110', '111', '112', '113', '114', '115', '116'];
  assert(await evaluate(`${JSON.stringify(metricNumbers)}.every(id =>
    document.querySelector('.review-catalogue a[href^="#/' + id + '/"] [aria-label="有可操作样例"]'))`));
  const templateNumbers = ['117', '118', '121', '122', '123', '124', '125', '126', '127', '128', '129', '130'];
  assert(await evaluate(`${JSON.stringify(templateNumbers)}.every(id =>
    document.querySelector('.review-catalogue a[href^="#/' + id + '/"] [aria-label="有可操作样例"]'))`));
  const controlNumbers = ['019', '033', '042', '058', '064', '066', '091'];
  assert(await evaluate(`${JSON.stringify(controlNumbers)}.every(id =>
    document.querySelector('.review-catalogue a[href^="#/' + id + '/"] [aria-label="有可操作样例"]'))`));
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

  await go('#/065/carousel');
  const opener = 'main button[aria-label="预览 节点会话概览.png"]';
  await click(opener);
  const gallery = 'dialog[open].image-preview-modal';
  const galleryCount = `document.querySelector('${gallery} .image-preview-count')?.textContent`;
  await poll(() => evaluate(`document.querySelector('${gallery} img')?.naturalWidth > 0`));
  assert.equal(await evaluate(galleryCount), '1 / 10');
  assert(await evaluate(`document.querySelector('${gallery} button[aria-label=上一张]').disabled`));
  const stageSize = `document.querySelector('${gallery} .image-preview-stage').getBoundingClientRect().height`;
  const firstHeight = await evaluate(stageSize);
  await screenshot('review-065-carousel.png');
  await key('ArrowRight', 39);
  await key('ArrowRight', 39);
  await poll(() => evaluate(`document.querySelector('${gallery} [role=alert]')?.textContent.includes('示例文件已移除')`));
  assert.equal(await evaluate(galleryCount), '3 / 10');
  assert.equal(await evaluate(stageSize), firstHeight);
  assert.equal(await evaluate(`getComputedStyle(document.querySelector('${gallery} .image-preview-slide')).animationDuration`), '0.16s');
  await delay(180);
  await screenshot('review-065-carousel-unavailable.png');
  await window.rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  assert.equal(await evaluate(`getComputedStyle(document.querySelector('${gallery} .image-preview-slide')).animationName`), 'none');
  await key('Escape', 27);
  await poll(() => evaluate(`!document.querySelector('${gallery}') && document.activeElement.matches('${opener}')`));
  await click('main button[aria-label="预览单张图片"]');
  await poll(() => evaluate(`!!document.querySelector('${gallery} img')`));
  assert.equal(await evaluate(galleryCount), undefined);
  await key('Escape', 27);
  await poll(() => evaluate(`!document.querySelector('${gallery}')`));
  await window.rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });

  await go('#/068/announcement');
  await click(buttons, '查看版本说明');
  assert.match(await evaluate("document.querySelector('.review-announcement-preview h2').textContent"), /版本说明 · 公告 A/);
  await screenshot('review-068-announcement.png');
  await click('main [aria-label="关闭此公告"]');
  await poll(async () => (await mainText()).includes('公告 A 已关闭'));
  assert.match(await evaluate('document.activeElement?.textContent'), /工作流待审/);
  await click(buttons, '公告 B');
  assert.match(await evaluate("document.querySelector('main article[data-dismissed=\"false\"] h2').textContent"), /项目文档已更新/);

  await go('#/084/data-grid');
  const grid = '[role=grid][aria-label="批量编辑网格"]';
  const b1 = '[data-cell-address="B1"]';
  const b3 = '[data-cell-address="B3"]';
  const stats = () => evaluate("document.querySelector('[aria-label=选区统计]').innerText");
  const points = await evaluate(`[${JSON.stringify(b1)}, ${JSON.stringify(b3)}].map(selector => {
    const r = document.querySelector(selector).getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })`);
  await window.rpc('Input.dispatchMouseEvent', { type: 'mousePressed', ...points[0], button: 'left', clickCount: 1 });
  await window.rpc('Input.dispatchMouseEvent', { type: 'mouseMoved', ...points[1], button: 'left', buttons: 1 });
  await window.rpc('Input.dispatchMouseEvent', { type: 'mouseReleased', ...points[1], button: 'left', clickCount: 1 });
  await poll(async () => (await stats()).includes('B1:B3'));
  assert.match(await stats(), /合计\D*40/);
  await click(b1);
  await key('ArrowDown', 40, 8);
  await key('ArrowDown', 40, 8);
  await poll(async () => (await stats()).includes('B1:B3'));
  assert.match(await stats(), /平均\D*13\.33/);
  await screenshot('review-084-data-grid.png');
  await click(b1);
  await key('Enter', 13);
  const numberInput = '[aria-label="编辑 B1 数量"]';
  await window.fill(numberInput, '-1');
  await key('Enter', 13);
  await poll(() => evaluate(`document.querySelector(${JSON.stringify(numberInput)})?.getAttribute('aria-invalid') === 'true'`));
  assert.match(await mainText(), /0 至 999,999/);
  await window.fill(numberInput, '27');
  await key('Enter', 13);
  const qty = () => evaluate(`document.querySelector(${JSON.stringify(b1)})?.textContent.trim()`);
  await poll(async () => await qty() === '27');
  await click(buttons, '撤销');
  await poll(async () => await qty() === '12');
  await click(buttons, '重做');
  await poll(async () => await qty() === '27');
  await evaluate(`document.querySelector(${JSON.stringify(grid)}).scrollTop = 36 * 220`);
  await poll(() => evaluate(`!!document.querySelector('[data-cell-address=B221]') && !document.querySelector(${JSON.stringify(b3)})`));
  await evaluate(`document.querySelector(${JSON.stringify(grid)}).scrollTop = 0`);
  await poll(async () => await qty() === '27');
  const a1 = '[data-cell-address="A1"]';
  const pasteGrid = text => evaluate(`(() => {
    const transfer = new DataTransfer();
    transfer.setData('text/plain', ${JSON.stringify(text)});
    document.querySelector(${JSON.stringify(grid)}).dispatchEvent(new ClipboardEvent('paste', {
      clipboardData: transfer, bubbles: true, cancelable: true
    }));
  })()`);
  await click(a1);
  await pasteGrid('粘贴原型\t31\t含 "引号", 逗号\r\n粘贴规范\t7\t复核\r\n');
  await poll(async () => await qty() === '31' && (await stats()).includes('A1:C2'));
  assert.match(await stats(), /合计\D*38/);
  await click(buttons, '导出样例');
  const csv = await evaluate("document.querySelector('[aria-label=\"CSV 内容\"]').value");
  assert.match(csv, /名称,数量,备注/);
  assert.match(csv, /粘贴原型,31,"含 ""引号"", 逗号"/);
  await click('main button[aria-label="关闭 CSV 预览"]');
  await click(buttons, '撤销');
  await poll(async () => await qty() === '27');
  await click(a1);
  await pasteGrid('未应用\t99\n未应用\t-1');
  assert.match(await evaluate("document.querySelector('[data-cell-address=B2] [role=alert]')?.textContent"), /0 至 999,999/);
  assert.equal(await qty(), '27');
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(a1)}).textContent.trim()`), '交互原型');
  await click(a1);
  await pasteGrid('多行原型\t31\t"含""引号""\n另起一行"');
  await poll(async () => await qty() === '31');
  assert.equal(await evaluate("document.querySelector('[data-cell-address=C1] .boardui-data-grid__value').textContent"), '含"引号"\n另起一行');
  assert.equal(await evaluate("document.querySelector('[data-cell-address=A2] .boardui-data-grid__value').textContent"), '视觉规范');
  await click(buttons, '撤销');
  await poll(async () => await qty() === '27');
  await click('[data-cell-address=C1]');
  await pasteGrid('不写入\t超出列');
  assert.match(await evaluate("document.querySelector('[data-cell-address=C1] [role=alert]')?.textContent"), /超出/);
  assert.equal(await evaluate("document.querySelector('[data-cell-address=C1] .boardui-data-grid__value').textContent"), '第一批');
  await click(a1);
  await pasteGrid('不写入\t99\t"缺少闭合引号');
  assert.match(await evaluate("document.querySelector('[data-cell-address=C1] [role=alert]')?.textContent"), /引号格式错误/);
  assert.equal(await qty(), '27');

  await go('#/089/important-alerts-card');
  const reminders = 'main [role=list][aria-label="当前重要提醒"], main ul[aria-label="当前重要提醒"]';
  const messageTitles = await evaluate(`Array.from(document.querySelector(${JSON.stringify(reminders)}).children, item => item.querySelector('h3').textContent)`);
  assert.deepEqual(messageTitles, ['文档保存失败', '采集节点异常', '待回答', '复核权限待确认', '待核对']);
  assert.doesNotMatch(await mainText(), /历史已处理/);
  await click('main ul[aria-label="当前重要提醒"] li:first-child button', '打开原位置');
  await poll(() => evaluate("document.querySelector('.review-important-alerts-source h3')?.textContent === '发布清单.md'"));
  const missingScroll = await evaluate(`(() => {
    const list = document.querySelector(${JSON.stringify(reminders)});
    list.scrollTop = 30;
    list.children[1].querySelector('button').focus();
    return list.scrollTop;
  })()`);
  await key('Enter', 13);
  await poll(async () => (await mainText()).includes('相关节点已移除'));
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(reminders)}).scrollTop`), missingScroll);
  await screenshot('review-089-work-alerts.png');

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
  await go('#/068/announcement');
  assert.match(await mainText(), /公告 A 已关闭/);
  assert(await evaluate('document.querySelector("main article[data-dismissed=true]").inert'));
  await go('#/074/agent-runtime');
  assert.equal(await evaluate('document.querySelectorAll(\'[aria-label="已收到的样例回执"] li\').length'), 5);
  await click(buttons, '清除回执');
  assert.match(await mainText(), /等待样例操作/);
});
