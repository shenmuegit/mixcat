import assert from 'node:assert/strict';
import test from 'node:test';
import { projectDirectory } from '../src/core/paths.ts';
import { openFeedFixture } from './feed-electron-fixture.mjs';

test('076 shared document titles remain fully visible and editable at desktop zoom', async t => {
  const projectName = '标题排版验收';
  const title = '发布验收与交接记录：跨团队确认本期交付、测试结果、遗留事项、回退窗口和当前负责人 Release checklist';
  const addition = ' Pgypq';
  const body = ['以下事项用于核对交付范围、资源链接和变更记录。', '## 交接要点',
    ...Array.from({length: 12}, (_, i) => `第 ${i + 1} 项交接记录，核对反馈和负责人。`),
    '## 交接结论', '请确认本期交付的变更和后续负责人。'].join('\n\n');
  let projectId, documentId, noteId;
  const app = await openFeedFixture(t, { async prepare(engine, fixture) {
    const {snapshot} = await engine.command({type: 'create_project', name: projectName, root: projectDirectory(fixture, 'titles')});
    projectId = snapshot.selected.project.id;
    const document = await engine.command({type: 'update_project_item', projectId,
      input: {operation: 'create', kind: 'document', request_id: crypto.randomUUID(), title, body}});
    documentId = document.projectItem.item.id;
    const {notes} = await engine.command({type: 'get_notes'});
    const note = await engine.command({type: 'update_note', input: {
      operation: 'create', request_id: crypto.randomUUID(), expected_revision: notes.revision, title, body,
    }});
    noteId = note.noteId;
  }});
  const {click, evaluate, fill, poll, pressKey, rpc, screenshot} = app;
  await rpc('Emulation.setFocusEmulationEnabled', {enabled: true});
  await rpc('Emulation.setEmulatedMedia', {features: [{name: 'prefers-reduced-motion', value: 'reduce'}]});
  await evaluate("document.documentElement.dataset.theme = 'dark'");
  const resize = (width, height, deviceScaleFactor) => rpc('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor, mobile: false});

  async function verifyTitle(surface, {pane, toolbar, scrollRegion, scrollBody, reopen, savedTitle}) {
    const titleSelector = `${pane} .document-title`;
    const measure = () => evaluate(`(() => {
      const field = document.querySelector(${JSON.stringify(titleSelector)});
      if (!field) return null;
      const rect = field.getBoundingClientRect();
      const body = field.closest('.shared-document').querySelector('.document-live-editor').getBoundingClientRect();
      const style = getComputedStyle(field);
      const scroll = document.querySelector(${JSON.stringify(scrollRegion)});
      return { tag: field.tagName, value: field.value ?? field.textContent, width: field.clientWidth, height: field.clientHeight,
        scrollHeight: field.scrollHeight, scrollWidth: field.scrollWidth, scrollTop: field.scrollTop,
        bodyOffset: body.top - rect.top, lineHeight: parseFloat(style.lineHeight), windowWidth: document.documentElement.scrollWidth,
        paneOverflow: scroll.scrollWidth - scroll.clientWidth };
    })()`);
    for (const [width, height, scale] of [[1460, 960, 1], [880, 576, 1.25]]) {
      await resize(width, height, scale);
      await poll(() => evaluate(`innerWidth === ${width} && innerHeight === ${height} && devicePixelRatio === ${scale}
        && document.documentElement.scrollWidth === ${width}`));
      const reading = await poll(async () => { const state = await measure(); return state?.tag === 'H1' && state; });
      assert.equal(reading.value, title);
      await click(toolbar, '编辑');
      const editing = await poll(async () => { const state = await measure(); return state?.tag === 'TEXTAREA' && state; });
      t.diagnostic(JSON.stringify({surface, width, height, scale, reading, editing}));
      assert(editing.height > editing.lineHeight * 2, `${surface} preserves multiple lines of the long title`);
      assert(editing.scrollHeight <= editing.height + 1, `${surface} title fits vertically at ${scale}×`);
      assert(editing.scrollWidth <= editing.width + 1 && editing.windowWidth === width, `${surface} fits the window width`);
      assert(reading.paneOverflow <= 1 && editing.paneOverflow <= 1, `${surface} body stays within its pane in both modes`);
      assert.equal(editing.value, title);
      assert(Math.abs(editing.bodyOffset - reading.bodyOffset) <= 1, `${surface} read and edit keep the same title and body layout`);
      await click(toolbar, '阅读');
    }

    await click(toolbar, '编辑');
    await click(titleSelector);
    await pressKey('End', 'End', 35, 2);
    await rpc('Input.insertText', {text: addition});
    const entered = await poll(async () => { const state = await measure(); return state?.value === title + addition && state; });
    assert.equal(entered.scrollTop, 0, `${surface} has no internal scroll after typing at the end of the title`);
    if (surface === 'project-document') await click(toolbar, '收起大纲与引用');
    await screenshot(`076-${surface}-title-125.png`);
    await click(toolbar, '阅读');
    await poll(async () => (await savedTitle()) === title + addition);
    await poll(async () => (await measure())?.tag === 'H1');
    await evaluate(`document.querySelector(${JSON.stringify(scrollRegion)}).scrollTop = 0`);
    await scrollBody();
    await poll(() => evaluate(`document.querySelector(${JSON.stringify(scrollRegion)}).scrollTop > 0`));
    await reopen(titleSelector);
    await poll(async () => { const state = await measure(); return state?.tag === 'H1' && state.value === title + addition; });
    await resize(1460, 960, 1);
  }

  const openNote = async () => {
    await fill('[aria-label=搜索笔记]', '发布验收与交接记录');
    await click('.notes-search-results button', '发布验收与交接记录');
    await fill('[aria-label=搜索笔记]', '');
  };
  const titleClosed = selector => poll(() => evaluate(`!document.querySelector(${JSON.stringify(selector)})?.getClientRects().length`));
  await click('.icon-rail button[aria-label="笔记"]');
  await openNote();
  await verifyTitle('note', {
    pane: '.notes-document-pane', toolbar: '.notes-document-toolbar button', scrollRegion: '.notes-document-scroll',
    async scrollBody() {
      const point = await evaluate(`(() => {
        const rect = document.querySelector('.notes-document-scroll').getBoundingClientRect();
        return { x: rect.left + 80, y: rect.bottom - 32 };
      })()`);
      await rpc('Input.dispatchMouseEvent', {type: 'mouseWheel', ...point, deltaX: 0, deltaY: 500});
    },
    async reopen(selector) {
      await click('.notes-document-toolbar button', '脑图');
      await titleClosed(selector);
      await openNote();
    },
    async savedTitle() {
      const {notes} = await app.engine.command({type: 'get_notes'});
      return notes.notes.find(note => note.id === noteId)?.title;
    },
  });

  const openDocument = async () => {
    await click('.project-view-nav button', '文档');
    await click(`[data-document-key="file:${documentId}"]`);
  };
  await click('.icon-rail button[aria-label="项目"]');
  await click('#sidebar-project-list button,.project-card', projectName);
  await openDocument();
  await verifyTitle('project-document', {
    pane: '.document-workspace', toolbar: '.item-detail-heading button', scrollRegion: '.document-workspace .management-detail',
    async scrollBody() {
      await click('.item-detail-heading button', '展开大纲与引用');
      await click('.document-sidebar button', '交接结论');
    },
    async reopen(selector) {
      await click('.project-view-nav button', '工作流');
      await titleClosed(selector);
      await openDocument();
    },
    async savedTitle() {
      const {projectItem} = await app.engine.command({type: 'get_project_item', projectId, itemId: documentId});
      return projectItem.item.title;
    },
  });
});
