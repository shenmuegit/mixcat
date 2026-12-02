import assert from 'node:assert/strict';
import test from 'node:test';
import { openFeedFixture } from './feed-electron-fixture.mjs';

test('theme switching retains the open note and its scroll while keeping CodeMirror editable', { timeout: 60000 }, async t => {
  const title = '主题切换 · 笔记';
  const body = Array.from({ length: 65 }, (_, i) => `资料核对记录 ${i + 1}`).join('\n\n');
  const f = await openFeedFixture(t, {
    async prepare(engine) {
      const { notes } = await engine.command({ type: 'get_notes' });
      await engine.command({ type: 'update_note', input: {
        operation: 'create', request_id: crypto.randomUUID(), expected_revision: notes.revision, title, body: '等待核对',
      } });
    },
  });
  const { click, evaluate, fill, poll } = f;
  await click('.icon-rail [aria-label="笔记"]');
  await fill('[aria-label="搜索笔记"]', title);
  await click('.notes-search-results button', title);
  await fill('[aria-label="搜索笔记"]', '');
  await click('.notes-document-toolbar button', '编辑');
  const noteBody = async () => (await f.engine.command({ type: 'get_notes' })).notes.notes.find(note => note.title === title).body;
  await fill('[aria-label="笔记正文"]', body);
  await poll(async () => await noteBody() === body);
  await poll(() => evaluate("document.querySelector('.notes-document-toolbar [role=status]').textContent === '已保存'"));

  const viewport = "document.querySelector('.notes-document-scroll')";
  await poll(() => evaluate(`!!document.querySelector('[aria-label=笔记正文]') &&
    ${viewport}.scrollHeight - ${viewport}.clientHeight > 700`));
  const scrollTop = await evaluate(`new Promise(resolve => {
    window.themeEditor = document.querySelector('[aria-label=笔记正文]');
    window.themeEditor.blur();
    ${viewport}.scrollTop = 630;
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(${viewport}.scrollTop)));
  })`);
  assert(scrollTop > 300, 'the open document is scrolled away from its title');
  for (const [theme, label] of [['dark', '暗色 · 石墨灰'], ['violet', '紫蓝 · 霓光'], ['light', '浅色']]) {
    await click('.icon-rail [aria-label="设置"]');
    await click('.theme-choice', label);
    await poll(() => evaluate(`document.documentElement.dataset.theme === ${JSON.stringify(theme)}`));
    await click('.icon-rail [aria-label="笔记"]');
    await poll(() => evaluate("!document.querySelector('.notes-host').hidden"));
    assert.equal(await evaluate("document.querySelector('[aria-label=笔记正文]') === window.themeEditor"), true);
    await poll(() => evaluate(`${viewport}.scrollTop === ${scrollTop}`)).catch(async () => {
      assert.equal(await evaluate(`${viewport}.scrollTop`), scrollTop, `note scroll after switching to ${theme}`);
    });
  }

  assert.equal(await noteBody(), body);
  const edited = `${body}\n\n已检查`;
  await fill('[aria-label="笔记正文"]', edited);
  await poll(async () => await noteBody() === edited);
  await f.screenshot('theme-note-editor.png');
});
