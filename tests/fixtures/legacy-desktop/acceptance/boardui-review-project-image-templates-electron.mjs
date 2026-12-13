import assert from 'node:assert/strict';
import test from 'node:test';
import { openBoarduiReviewFixture } from './boardui-review-electron-fixture.mjs';

async function openTemplate(t, prefix, hash, heading) {
  const browser = await openBoarduiReviewFixture(t, prefix);
  await browser.poll(() => browser.evaluate("location.hash.startsWith('#/') && !!document.querySelector('main h1')"));
  await browser.rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
  await browser.evaluate(`location.hash = ${JSON.stringify(hash)}`);
  await browser.poll(() => browser.evaluate(`location.hash === ${JSON.stringify(hash)} &&
    document.querySelector('.review-entry-id')?.textContent.startsWith(${JSON.stringify(hash.split('/')[1])}) &&
    document.activeElement === document.querySelector('main h1')`));
  assert.equal(await browser.evaluate("document.querySelector('main h1').textContent"), heading);
  return browser;
}

async function resize(browser, width, height, deviceScaleFactor = 1) {
  await browser.rpc('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor, mobile: false });
  await browser.poll(() => browser.evaluate(`innerWidth === ${width}`));
}

async function key(browser, name) {
  const keyCode = name === 'Escape' ? 27 : 13;
  for (const type of ['keyDown', 'keyUp']) await browser.rpc('Input.dispatchKeyEvent', {
    type, key: name, code: name, windowsVirtualKeyCode: keyCode,
    ...(type === 'keyDown' && name === 'Enter' ? { text: '\r' } : {}),
  });
}

async function theme(browser, name) {
  await browser.evaluate(`{
    const picker = document.querySelector('select[aria-label="主题"]');
    picker.value = ${JSON.stringify(name)};
    picker.dispatchEvent(new Event('change', { bubbles: true }));
  }`);
  await browser.poll(() => browser.evaluate(`document.documentElement.dataset.theme === ${JSON.stringify(name)}`));
}

test('122 reconciles the known queue, opens projects by scope and creates a local project from empty', async t => {
  const ui = await openTemplate(t, 'home-122', '#/122/template-home-dashboard', '项目首页概览');
  await resize(ui, 1440, 980);
  const overview = '.project-home-template';
  const reviewSummary = '[aria-label="待人工核对"]';
  const allProjects = '.project-template-all-list button';
  const panels = await ui.evaluate(`[...document.querySelectorAll('.project-template-recent-card')].map(card => {
    const bounds = card.getBoundingClientRect(); return { width: bounds.width, top: bounds.top };
  })`);
  assert.equal(panels.length, 3);
  assert(panels.every(card => card.width >= 210 && card.top === panels[0].top));
  assert.equal(await ui.evaluate(`document.querySelector('${overview}').getBoundingClientRect().width <= 960`), true);
  assert.equal(await ui.evaluate(`document.querySelectorAll('${allProjects}').length`), 3);
  assert.equal(await ui.evaluate(`document.querySelector('${reviewSummary} strong').textContent`), '2');
  assert.match(await ui.evaluate(`document.querySelector('${reviewSummary}').innerText`), /访谈资料 · 读数未提供/);
  await ui.screenshot('review-122-project-home-wide.png');

  const reviewCount = `${reviewSummary} strong`;
  const beforeReviews = `${reviewSummary} button[aria-label="查看待人工核对 · 2 条"]`;
  await ui.click(reviewCount, '2');
  const reviewDetail = 'dialog[open][aria-label="待人工核对"]';
  await ui.poll(() => ui.evaluate(`document.activeElement.matches('${reviewDetail} h2 > span')`));
  assert.deepEqual(await ui.evaluate(`[...document.querySelectorAll('${reviewDetail} li small')].map(item => item.textContent)`), [
    '松湖图像 · REV-122-018', '松湖图像 · REV-122-023',
  ]);
  await ui.screenshot('review-122-project-home-reviews.png');
  await key(ui, 'Escape');
  await ui.poll(() => ui.evaluate(`document.activeElement.matches('${beforeReviews}')`));
  assert.equal(await ui.evaluate(`document.querySelectorAll('${reviewSummary} button[aria-haspopup=dialog]').length`), 1);
  await key(ui, 'Enter');
  await ui.poll(() => ui.evaluate(`document.activeElement.matches('${reviewDetail} h2 > span')`));
  await key(ui, 'Escape');
  await ui.poll(() => ui.evaluate(`document.activeElement.matches('${beforeReviews}')`));

  await ui.click('button[aria-label="打开项目 访谈资料"]');
  const unknownProject = 'dialog[open][aria-label="访谈资料"]';
  await ui.poll(() => ui.evaluate(`!!document.querySelector('${unknownProject}')`));
  const unknown = await ui.evaluate(`document.querySelector('${unknownProject}').innerText`);
  assert.match(unknown, /待人工核对 · 读数未提供/);
  assert.doesNotMatch(unknown, /查看待人工核对/);
  await key(ui, 'Escape');
  await ui.poll(() => ui.evaluate("document.activeElement.matches('[aria-label=\"打开项目 访谈资料\"]')"));
  assert.equal(await ui.evaluate(`document.querySelectorAll('${allProjects}').length`), 3);

  await resize(ui, 400, 920, 1.25);
  await theme(ui, 'violet');
  await ui.click('.review-motion-control input');
  const narrow = await ui.evaluate(`[...document.querySelectorAll('.project-template-recent-card')].map(card => card.getBoundingClientRect().top)`);
  assert(narrow[0] < narrow[1] && narrow[1] < narrow[2]);
  assert.equal(await ui.evaluate("getComputedStyle(document.querySelector('.project-template-recent-grid')).animationName"), 'none');
  assert.equal(await ui.evaluate(`document.querySelector('${overview}').scrollWidth === document.querySelector('${overview}').clientWidth`), true);
  await ui.click('.workspace-template-scenario button', '空首页');
  assert.equal(await ui.evaluate(`document.querySelector('${overview} h2').textContent`), '尚无项目');
  assert.equal(await ui.evaluate(`document.querySelectorAll('${allProjects}').length`), 0);
  await ui.screenshot('review-122-empty-home.png');
  await ui.click(`${overview} button`, '新建项目');
  await ui.poll(() => ui.evaluate("document.activeElement.matches('.project-template-form input')"));
  await ui.fill('.project-template-form input', '沿岸图片整理');
  await key(ui, 'Enter');
  await ui.poll(() => ui.evaluate(`document.querySelectorAll('${allProjects}').length === 1`));
  assert.match(await ui.evaluate(`document.querySelector('${allProjects}').innerText`), /沿岸图片整理/);
  assert.match(await ui.evaluate(`document.querySelector('${overview}').innerText`), /已创建「沿岸图片整理」/);
  await ui.screenshot('review-122-project-home-narrow.png');
});

test('130 tracks the isolated workflow by run ID and returns from a local asset preview and reference', async t => {
  const ui = await openTemplate(t, 'image-130', '#/130/template-ai-image-generation', 'ComfyUI 生成与成果');
  await resize(ui, 1440, 980);
  const openRecords = '.image-template-toolbar button:not(.workspace-template-primary)';
  const openRun = '.image-template-toolbar .workspace-template-primary';
  const input = '.image-template-assistant-form textarea';
  const runDetail = '.image-template-run-detail';
  const records = 'dialog.image-template-dialog[open]';
  const runText = () => ui.evaluate(`document.querySelector('${runDetail}')?.innerText ?? ''`);
  const choose = label => ui.click('.workspace-template-scenario button', label);
  const activeFocus = selector => ui.poll(() => ui.evaluate(`document.activeElement.matches(${JSON.stringify(selector)})`));
  await ui.fill(input, '保留远山层次');
  await ui.poll(() => ui.evaluate("!document.querySelector('.image-template-assistant-form button[type=submit]').disabled"));
  const layout = await ui.evaluate(`{
    const canvas = document.querySelector('.image-template-canvas').getBoundingClientRect();
    const assistant = document.querySelector('.image-template-assistant').getBoundingClientRect();
    ({ canvas: canvas.width, assistant: assistant.width, row: canvas.top === assistant.top });
  }`);
  assert(layout.canvas >= 420 && layout.assistant === 360 && layout.row);
  await ui.screenshot('review-130-workspace-wide.png');
  await ui.click(openRecords);
  await activeFocus(`${records} h2 > span`);
  await ui.poll(() => ui.evaluate(`document.querySelectorAll('${records} .image-template-outcome img')
    .length === 2 && [...document.querySelectorAll('${records} .image-template-outcome img')].every(image => image.naturalWidth === 760)`));
  assert.match(await runText(), /RUN-130-021.*PROMPT-130-021-A/s);
  assert.equal(await ui.evaluate("document.querySelectorAll('.image-template-outcome-grid').length"), 1);
  assert.equal(await ui.evaluate("getComputedStyle(document.querySelector('.image-template-outcome-grid')).gridTemplateColumns.split(' ').length"), 2);
  await ui.poll(() => ui.evaluate(`document.querySelector('${records}').getAnimations({ subtree: true })
    .every(animation => animation.playState !== 'running')`));
  await ui.screenshot('review-130-native-outputs.png');
  const openMorning = '[aria-label="打开成果 松湖清晨"]';
  await ui.evaluate(`document.querySelector('${openMorning}').focus()`);
  await key(ui, 'Enter');
  await ui.poll(() => ui.evaluate("document.querySelector('dialog.image-preview-modal[open] img')?.naturalWidth === 760"));
  assert.equal(await ui.evaluate("document.querySelector('dialog.image-preview-modal[open] img').alt"), '松湖清晨');
  await key(ui, 'Escape');
  await activeFocus(openMorning);
  await ui.click('[aria-label="引用到助手并反馈 林脊暮色"]');
  await activeFocus(input);
  assert.equal(await ui.evaluate(`document.querySelector('${input}').value`), '保留远山层次');
  assert.match(await ui.evaluate("document.querySelector('.image-template-reference').innerText"), /林脊暮色 · RUN-130-021 · ASSET-130-021-B/);
  await ui.click('.image-template-assistant-form button[type=submit]');
  assert.match(await ui.evaluate("document.querySelector('.image-template-assistant [role=log]').innerText"), /RUN-130-021.*保留远山层次/s);

  await choose('无模型');
  assert.equal(await ui.evaluate(`document.querySelector('${openRun}').ariaDisabled`), 'true');
  await ui.evaluate(`document.querySelector('${openRun}').click()`);
  assert.match(await ui.evaluate("document.querySelector('.image-template-toolbar p').innerText"), /选择一个可用的模型/);
  await choose('成功');
  await ui.click(openRun);
  await ui.poll(() => ui.evaluate(`document.querySelector('${openRun}').textContent.includes('正在受理')`));
  await ui.poll(() => ui.evaluate("document.querySelector('.image-template-toolbar p').innerText.includes('原生队列中')"));
  await ui.click(openRecords);
  await ui.click('.image-template-run-actions button', '停止等待');
  await ui.click('.image-template-run-actions button', '请求远端取消');
  assert.match(await runText(), /RUN-130-030.*PROMPT-130-030-A.*已停止本地等待.*等待供应商确认/s);
  await ui.click('.image-template-history button', 'RUN-130-029');
  assert.match(await runText(), /RUN-130-029.*PROMPT-130-029-A/s);
  assert.doesNotMatch(await runText(), /已停止本地等待|等待供应商确认/);
  await ui.click('.image-template-history button', '林脊暮色');
  assert.match(await runText(), /RUN-130-025.*保存节点没有完成后处理.*恢复的供应商中间产物.*ASSET-130-025-R/s);
  assert.doesNotMatch(await runText(), /已停止本地等待|等待供应商确认/);
  await ui.click('.image-template-history button', '回执待核对');
  assert.match(await runText(), /RUN-130-023.*未取得回执.*无法确认工作流是否已执行/s);
  assert.equal(await ui.evaluate("document.querySelectorAll('.image-template-run-actions button').length"), 0);
  await ui.click('.image-template-history button', 'RUN-130-030');
  assert.match(await runText(), /RUN-130-030.*已停止本地等待.*等待供应商确认/s);
  await key(ui, 'Escape');
  await activeFocus(openRecords);

  await resize(ui, 390, 960, 1.25);
  await theme(ui, 'light');
  await choose('成功');
  await ui.click('.review-motion-control input');
  await ui.click(openRecords);
  await ui.poll(() => ui.evaluate(`!!document.querySelector('${records} .image-template-outcome-grid')`));
  assert.equal(await ui.evaluate(`getComputedStyle(document.querySelector('${records}')).animationName`), 'none');
  assert.equal(await ui.evaluate("getComputedStyle(document.querySelector('.image-template-outcome-grid')).gridTemplateColumns.split(' ').length"), 1);
  assert.equal(await ui.evaluate("getComputedStyle(document.querySelector('.image-template-outcome img')).animationName"), 'none');
  assert.equal(await ui.evaluate(`document.querySelector('${records}').scrollWidth === document.querySelector('${records}').clientWidth`), true);
  await ui.screenshot('review-130-native-outputs-narrow.png');
});
