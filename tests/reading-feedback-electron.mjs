import assert from 'node:assert/strict';
import test from 'node:test';
import { renameSync } from 'node:fs';
import { join } from 'node:path';
import { openFeedFixture, createCollection, openCollection, saveResult } from './feed-electron-fixture.mjs';
import { itemLink } from '../src/shared/project-items.ts';

const pane = '.document-workspace .management-detail';
const resultBody = '.feed-result-drawer-content';
const readItem = id => command => command.type === 'get_project_item' && command.itemId === id;
const readResult = id => command => command.type === 'get_feed_entry' && command.entryId === id;
const retryDocument = `${pane} button[aria-label="重试读取文档"]`;

test('project reading skeleton fits the upcoming document and a refresh keeps the working editor', async t => {
  const f = await openFeedFixture(t, { subscribeApp: true });
  const project = (await f.engine.command({ type: 'create_demo' })).snapshot.selected.project;
  const longBody = Array.from({ length: 100 }, (_, i) => `第 ${i + 1} 段 · 保持正文阅读位置。`).join('\n\n');
  async function create(title, body = longBody) {
    return (await f.engine.command({ type: 'update_project_item', projectId: project.id,
      input: { operation: 'create', request_id: crypto.randomUUID(), kind: 'document', title, body } })).projectItem.item;
  }
  const wide = await create('执行清单'), narrow = await create('交接笔记');
  const viewport = (width, height = 850) => f.rpc('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  const motion = value => f.rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value }] });
  const open = item => f.click(`[data-document-key="file:${item.id}"]`);
  await f.click('.icon-rail button', '项目');
  await f.click('#sidebar-project-list button', project.name);
  await f.click('.project-view-nav button', '文档');
  assert(await f.evaluate(`(() => {
    window.originalDocumentStatus = document.querySelector('.document-workspace .reading-status[role=status][aria-atomic=true]');
    return !!window.originalDocumentStatus && !window.originalDocumentStatus.textContent;
  })()`));
  for (const [width, item] of [[1550, wide], [1100, narrow]]) {
    await viewport(width);
    const reduced = width === 1100;
    await motion(reduced ? 'reduce' : 'no-preference');
    const loading = f.hold(readItem(item.id));
    await open(item);
    await loading.arrived;
    const placeholder = await f.poll(() => f.evaluate(`(() => {
      const lines = document.querySelector('${pane} .reading-placeholder-lines');
      const status = document.querySelector('.document-workspace .reading-status');
      if (!lines || status?.textContent !== '正在读取文档…') return null;
      const {left,width} = lines.getBoundingClientRect();
      return { left, width, sameStatus: status === window.originalDocumentStatus, decorative: lines.parentElement.getAttribute('aria-hidden'),
        bars: [...lines.children].map(line => { const {width,height} = line.getBoundingClientRect();
          return {width,height,radius:getComputedStyle(line).borderRadius}; }) };
    })()`));
    assert(await f.evaluate(`!document.querySelector('.document-sidebar')?.textContent.includes('当前文档没有标题')`));
    await f.screenshot(`document-loading-${width}.png`);
    loading.release();
    await f.poll(() => f.evaluate(`document.querySelector('${pane} h1.document-title')?.textContent === ${JSON.stringify(item.title)}`));
    const actual = await f.evaluate(`(() => {
      const body = document.querySelector('${pane} .document-reading .project-markdown');
      const {left,width} = body.getBoundingClientRect();
      const effect = getComputedStyle(body.closest('form'));
      return {left,width,animation:effect.animationName,duration:effect.animationDuration};
    })()`);
    assert(Math.abs(actual.left - placeholder.left) < 1 && Math.abs(actual.width - placeholder.width) < 1,
      `placeholder and document use the same column at ${width}px: ${JSON.stringify({ placeholder, actual })}`);
    assert(placeholder.sameStatus, 'the existing document status announces the delayed read');
    assert.equal(placeholder.decorative, 'true');
    assert.deepEqual(placeholder.bars.map(({height,radius}) => [height,radius]), [[24,'8px'],[14,'6px'],[14,'6px'],[14,'6px']]);
    assert(Math.abs(placeholder.bars[0].width - Math.min(240, actual.width)) < 1);
    assert.equal(reduced ? actual.animation : actual.duration, reduced ? 'none' : '0.12s');
    if (reduced) await f.screenshot('document-loaded-1100.png');
  }
  const next = await create('风险事项');
  await f.poll(() => f.evaluate(`!!document.querySelector('[data-document-key="file:${next.id}"]')`));
  f.rejectNext(readItem(next.id), '正文目录暂不可用');
  await open(next);
  const error = `${pane} [role=alert]`;
  await f.poll(() => f.evaluate(`document.querySelector('${error}')?.textContent.includes('正文目录暂不可用')`));
  assert(await f.evaluate(`document.querySelector('${pane} .item-detail-heading').compareDocumentPosition(document.querySelector('${error}')) & Node.DOCUMENT_POSITION_FOLLOWING`));
  await f.screenshot('document-loading-error.png');
  await f.click(retryDocument);
  await f.poll(() => f.evaluate(`document.querySelector('${pane} h1.document-title')?.textContent === ${JSON.stringify(next.title)}`));

  await f.click(`${pane} .item-detail-heading button`, '编辑');
  const editor = `${pane} .cm-content[contenteditable=true]`;
  const titleField = `${pane} .document-editing .document-title`;
  const selector = JSON.stringify(editor);
  const frame = `document.querySelector('${pane}')`;
  const refresh = body => create(`背景文档 ${crypto.randomUUID().slice(0, 6)}`, body);
  await f.poll(() => f.evaluate(`!!document.querySelector(${selector})`));
  // An empty title keeps the current input editable without starting a save that supersedes the read.
  await f.fill(titleField, '');
  await f.poll(() => f.evaluate(`document.querySelector('${titleField}')?.value === ''`));
  const refreshing = f.hold(readItem(next.id));
  const backlink = await refresh(itemLink(project.id, next));
  const reply = await refreshing.arrived;
  assert(reply?.projectItem?.backlinks.some(link => link.itemId === backlink.id), `held document reply includes the new backlink: ${JSON.stringify(reply?.projectItem?.backlinks)}`);
  await f.click(editor);
  await f.rpc('Input.insertText', { text: '加上回滚清单。' });
  const top = await f.evaluate(`${frame}.scrollTop=610; ${frame}.scrollTop`);
  const editing = `document.querySelector(${selector})?.textContent.includes('加上回滚清单。') && document.activeElement === document.querySelector(${selector})`;
  assert(top > 500 && await f.evaluate(editing));
  refreshing.release();
  await f.poll(() => f.evaluate(`document.querySelector('.document-sidebar .item-links')?.textContent.includes(${JSON.stringify(backlink.title)})`)).catch(async error => {
    await f.screenshot('document-refresh-backlink-debug.png');
    assert.fail(`${error.message}: ${await f.evaluate("document.querySelector('.document-sidebar')?.textContent")}`);
  });
  assert.equal(await f.evaluate(`${frame}.scrollTop`), top);
  assert(await f.evaluate(editing), 'background document read preserves current input and editor focus');
  assert.equal(await f.evaluate(`document.querySelector('${titleField}').value`), '');
  assert.equal(await f.evaluate(`!!${frame}.querySelector('.reading-placeholder')`), false);
  await f.fill(titleField, next.title);
  await f.poll(async () => (await f.engine.command({ type: 'get_project_item', projectId: project.id, itemId: next.id })).projectItem.item.body.includes('加上回滚清单。'));
  await f.poll(() => f.evaluate(`document.querySelector('${pane} .item-detail-heading').textContent.includes('已保存')`));

  await f.click(editor);
  await f.evaluate(`${frame}.scrollTop=610`);
  const geometry = `(() => {
    const pane = ${frame};
    return { scrollTop: pane.scrollTop, toolbarHeight: pane.querySelector('.item-detail-heading').getBoundingClientRect().height };
  })()`;
  await f.evaluate('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))');
  const resting = await f.evaluate(geometry);
  f.rejectNext(readItem(next.id), '文档刷新暂时失败');
  await refresh();
  await f.poll(() => f.evaluate(`document.querySelector('${error}')?.textContent.includes('文档刷新暂时失败')`));
  assert.deepEqual(await f.evaluate(geometry), resting);
  assert(await f.evaluate(editing), 'refresh failure leaves the same document editable');
  await f.screenshot('document-refresh-error.png');
  await f.click(retryDocument);
  await f.poll(() => f.evaluate(`!document.querySelector('${error}') && !!document.querySelector(${selector})`));

  const missing = await create('暂缺正文'), reference = await create('反向引用记录', itemLink(project.id, missing));
  await f.poll(() => f.evaluate(`!!document.querySelector('[data-document-key="file:${missing.id}"]')`));
  const source = join(project.root, missing.path), hidden = source + '.hidden';
  renameSync(source, hidden);
  try {
    await open(missing);
    await f.poll(() => f.evaluate(`document.querySelector('${error}')?.textContent.includes('文档文件缺失')`));
    assert(await f.evaluate(`document.querySelector('.document-sidebar .item-links')?.textContent.includes(${JSON.stringify(reference.title)})`));
    assert(await f.evaluate(`!${frame}.querySelector('.document-canvas')`));
  } finally { renameSync(hidden, source); }
});

test('result drawer keeps the result title while reading or retrying its body', async t => {
  const f = await openFeedFixture(t), collection = await createCollection(f, '日志查看');
  const first = saveResult(f, collection, '结果一', '## 第一份正文\n\n' + '已经保存的正文。\n\n'.repeat(60));
  const second = saveResult(f, collection, '结果二', '## 第二份正文\n\n完整结果。');
  const execute = f.engine.command.bind(f.engine);
  let listArrived = false, failList = true, releaseList;
  const loadingList = new Promise(done => releaseList = done);
  t.after(() => releaseList());
  f.engine.command = async command => {
    const reply = await execute(command);
    if (command.type === 'list_feed_results' && command.collectionId === collection.collectionId) {
      listArrived = true;
      await loadingList;
      if (failList) throw Error('成果列表暂不可用');
    }
    return reply;
  };
  await openCollection(f, '日志查看');
  await f.poll(() => listArrived);
  await f.click('.feed-results-trigger');
  const rows = await f.poll(() => f.evaluate(`(() => {
    const lines = document.querySelector('.feed-result-list .reading-placeholder-lines');
    return lines && [...lines.children].map(line => line.getBoundingClientRect().height);
  })()`));
  assert.deepEqual(rows, [32,32,32]);
  await f.screenshot('result-list-loading.png');
  releaseList();
  await f.poll(() => f.evaluate("document.querySelector('.feed-result-drawer > .reading-failure [role=alert]')?.textContent === '成果列表暂不可用'"));
  failList = false;
  await f.click('.feed-result-drawer button[aria-label="重试读取列表"]');
  const initiallyOpen = await f.poll(() => f.evaluate(`document.querySelector('.feed-result-list [aria-pressed=true]')?.dataset.resultId`));
  await f.poll(() => f.evaluate(`!!document.querySelector('${resultBody} .project-markdown')`));
  assert(await f.evaluate(`(() => {
    window.originalResultStatus = document.querySelector('${resultBody} .reading-status[role=status][aria-atomic=true]');
    return !!window.originalResultStatus && !window.originalResultStatus.textContent;
  })()`));
  const target = initiallyOpen === first.entryId ? second : first;
  const row = `[data-result-id="${target.entryId}"]`;
  const title = await f.evaluate(`document.querySelector('${row} span').textContent`);
  const deferred = f.hold(readResult(target.entryId));
  await f.click(row);
  await deferred.arrived;
  await f.poll(() => f.evaluate(`document.querySelector('${resultBody} [role=status]')?.textContent === '正在读取结果…'`));
  assert(await f.evaluate(`document.querySelector('${resultBody} .reading-status') === window.originalResultStatus`));
  assert.equal(await f.evaluate(`document.querySelector('${resultBody} h3')?.textContent`), title);
  assert.equal(await f.evaluate(`document.querySelector('${row}').getBoundingClientRect().height`), 32);
  await f.screenshot('result-body-loading.png');
  deferred.release();
  await f.poll(() => f.evaluate(`!!document.querySelector('${resultBody} .project-markdown')`));
  assert.equal(await f.evaluate(`getComputedStyle(document.querySelector('${resultBody} .project-markdown')).animationDuration`), '0.12s');
  const otherRow = `[data-result-id="${initiallyOpen}"]`;
  const otherTitle = await f.evaluate(`document.querySelector('${otherRow} span').textContent`);
  f.rejectNext(readResult(initiallyOpen), '成果正文暂不可用');
  await f.click(otherRow);
  await f.poll(() => f.evaluate(`document.querySelector('${resultBody} [role=alert]')?.textContent === '成果正文暂不可用'`));
  assert.equal(await f.evaluate(`document.querySelector('${resultBody} h3')?.textContent`), otherTitle);
  await f.screenshot('result-body-error.png');
  await f.rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await f.click(`${resultBody} button`, '重试读取结果');
  await f.poll(() => f.evaluate(`!!document.querySelector('${resultBody} .project-markdown')`));
  assert.equal(await f.evaluate(`document.querySelector('${resultBody} h3').textContent`), otherTitle);
  assert.equal(await f.evaluate(`getComputedStyle(document.querySelector('${resultBody} .project-markdown')).animationName`), 'none');
  await f.screenshot('result-body-loaded.png');

  await f.click('button[aria-label="关闭执行结果"]');
  failList = true;
  f.engine.feed.changed();
  await f.poll(() => f.evaluate("document.querySelector('.feed-transcript .reading-failure [role=alert]')?.textContent === '成果列表暂不可用'"));
  failList = false;
  await f.click('.feed-transcript button[aria-label="重试读取列表"]');
  await f.poll(() => f.evaluate("!document.querySelector('.feed-transcript .reading-failure')"));
});
