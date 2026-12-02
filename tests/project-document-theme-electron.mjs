import assert from 'node:assert/strict';
import test from 'node:test';
import { projectDirectory } from '../src/core/paths.ts';
import { openFeedFixture } from './feed-electron-fixture.mjs';

test('Settings preserves the project list and focus in the cards and compact sidebar', { timeout: 60000 }, async t => {
  const app = await openFeedFixture(t, {
    async prepare(engine, fixture) {
      await engine.command({ type: 'create_project', root: projectDirectory(fixture, 'release'), name: '发布验证' });
    },
  });
  const { click, evaluate, poll, rpc } = app;
  const settings = '.icon-rail [aria-label="设置"]';
  const projects = '.icon-rail [aria-label="项目"]';
  await click(projects);
  await poll(() => evaluate('!!document.querySelector(".project-card")'));
  await evaluate('window.themeProjectCard = document.querySelector(".project-card"); window.themeProjectCard.focus()');
  await click(settings);
  await poll(() => evaluate('!!document.querySelector(".settings-page")'));
  assert.equal(await evaluate('document.querySelector(".project-card") === window.themeProjectCard'), true, 'the project card stays mounted in Settings');
  await click('.theme-choice:has(input[value="dark"])');
  await poll(() => evaluate('document.documentElement.dataset.theme === "dark"'));
  await click(projects);
  await poll(() => evaluate('!document.querySelector(".settings-page") && document.activeElement === window.themeProjectCard'));

  await rpc('Emulation.setDeviceMetricsOverride', { width: 1100, height: 780, deviceScaleFactor: 1.25, mobile: false });
  await poll(() => evaluate('!!document.querySelector(".app-shell-compact")'));
  await click('.workspace-sidebar-toggle[aria-expanded="false"]');
  await evaluate('window.themeProjectRow = document.querySelector("#sidebar-project-list button"); window.themeProjectRow.focus()');
  assert.equal(await evaluate('document.activeElement === window.themeProjectRow'), true);
  await click(settings);
  await click('.theme-choice:has(input[value="violet"])');
  await poll(() => evaluate('document.documentElement.dataset.theme === "violet"'));
  for (const type of ['keyDown', 'keyUp']) await rpc('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  assert.equal(await evaluate('document.querySelector(".workspace-sidebar-toggle").getAttribute("aria-expanded")'), 'true');
  assert(await evaluate('document.querySelector(".settings-page").contains(document.activeElement)'));
  await click(projects);
  await poll(() => evaluate('!document.querySelector(".settings-page") && document.activeElement === window.themeProjectRow'));
  assert.equal(await evaluate('document.querySelector("#sidebar-project-list button") === window.themeProjectRow && document.querySelector(".project-card") === window.themeProjectCard'), true);
  await app.screenshot('project-list-after-theme-settings.png');
});

test('Settings preserves an open project document, selection and autosave through theme changes', { timeout: 120000 }, async t => {
  const title = '发布交接文档';
  const original = Array.from({ length: 45 }, (_, index) => `第 ${index + 1} 段交接记录。`).join('\n\n') + '\n\n最后一行：';
  let project, item;
  const app = await openFeedFixture(t, {
    nativeFactory() { assert.fail('Reading Settings must not start an agent'); },
    async prepare(engine, fixture) {
      ({ project } = (await engine.command({ type: 'create_project', root: projectDirectory(fixture, 'release'), name: '主题验收' })).snapshot.selected);
      ({ item } = (await engine.command({ type: 'update_project_item', projectId: project.id, input: {
        request_id: crypto.randomUUID(), operation: 'create', kind: 'document', title, body: original,
      } })).projectItem);
    },
  });
  const { click, evaluate, poll, rpc } = app;
  const editor = '[aria-label="工作项正文"]';
  const key = async (name, windowsVirtualKeyCode, modifiers = 0) => {
    for (const type of ['keyDown', 'keyUp']) await rpc('Input.dispatchKeyEvent', {
      type, key: name, code: name, modifiers, windowsVirtualKeyCode,
      ...(name === 'Enter' && type === 'keyDown' ? { text: '\r' } : {}),
    });
  };
  const focusThemeChoices = async () => {
    for (let index = 0; index < 3; index++) await key('Tab', 9);
    await poll(() => evaluate('document.activeElement.matches(".theme-picker input:checked")'));
  };
  const savedBody = async () => (await app.engine.command({ type: 'get_project_item', projectId: project.id, itemId: item.id })).projectItem.item.body;
  const position = () => evaluate(`(() => {
    const content = document.querySelector('${editor}');
    const body = content.closest('.management-detail');
    return {
      selected: getSelection().toString(), focused: document.activeElement === content,
      scroll: body.scrollTop, width: body.getBoundingClientRect().width,
    };
  })()`);

  await click('.icon-rail [aria-label="项目"]');
  await click('.project-card', '主题验收');
  await poll(() => evaluate('!!document.querySelector(".react-flow")'));
  await evaluate('void (window.projectThemeCanvas = document.querySelector(".react-flow"))');
  await click('.project-view-nav button', '文档');
  await click('.document-file', title);
  await click('.item-detail-heading button', '编辑');
  await poll(() => evaluate(`document.querySelector('${editor}')?.isContentEditable`));
  await evaluate(`window.projectThemeEditor = document.querySelector('${editor}'); window.projectThemeEditor.focus()`);
  await key('End', 35, 2);
  const write = app.hold(command => command?.type === 'update_project_item' && command.input.operation === 'edit' && command.input.id === item.id, { before: true });
  await rpc('Input.insertText', { text: '需要核对' });
  await write.arrived;
  for (let index = 0; index < 2; index++) await key('ArrowLeft', 37, 8);
  await poll(async () => (await position()).selected === '核对');
  const before = await position();
  assert(before.scroll > 200, 'the editor is scrolled away from the start');
  assert(before.focused);
  await evaluate('window.projectExitPrompts = []; window.confirm = message => { window.projectExitPrompts.push(message); return false; }; void 0');

  await click('.icon-rail [aria-label="设置"]');
  assert.deepEqual(await evaluate('window.projectExitPrompts'), [], 'checking Settings does not leave a dirty project');
  await poll(() => evaluate('document.querySelector(".icon-rail [aria-current=page]")?.getAttribute("aria-label") === "设置"'));
  await click('.icon-rail [aria-label="信息流"]');
  assert.match(await evaluate('window.projectExitPrompts[0]'), /放弃并离开/);
  assert.equal(await evaluate('document.querySelector(".icon-rail [aria-current=page]")?.getAttribute("aria-label")'), '设置');

  await click('.icon-rail [aria-label="设置"]');
  await focusThemeChoices();
  for (const theme of ['dark', 'violet', 'light']) {
    await key('ArrowRight', 39);
    await poll(() => evaluate(`document.documentElement.dataset.theme === '${theme}'`));
    const covered = await position();
    assert.deepEqual([covered.scroll, covered.width], [before.scroll, before.width]);
    assert.equal(covered.focused, false);
    assert.equal(await evaluate(`document.querySelector('${editor}') === window.projectThemeEditor && document.querySelector('.react-flow') === window.projectThemeCanvas`), true);
  }
  write.release();
  await poll(async () => await savedBody() === `${original}需要核对`);
  await click('.icon-rail [aria-label="项目"]');
  const restored = await poll(async () => {
    const current = await position();
    return current.focused && current.selected === before.selected && current;
  });
  assert.equal(await evaluate('document.querySelector(".project-view-nav [aria-current=page]")?.textContent'), '文档');
  assert.deepEqual(restored, before);
  await rpc('Input.insertText', { text: '修订' });
  await poll(async () => await savedBody() === `${original}需要修订`);
  await app.screenshot('project-document-after-themes.png');

  await rpc('Emulation.setDeviceMetricsOverride', { width: 1100, height: 780, deviceScaleFactor: 1.25, mobile: false });
  await poll(() => evaluate('!!document.querySelector(".app-shell-compact")'));
  const compact = await position();
  await click('.icon-rail [aria-label="设置"]');
  await focusThemeChoices();
  await key('ArrowRight', 39);
  await poll(() => evaluate('document.documentElement.dataset.theme === "dark"'));
  assert.equal((await position()).width, compact.width);
  await app.screenshot('project-theme-settings-compact.png');
  await evaluate('document.querySelector(\'.icon-rail [aria-label="项目"]\').focus()');
  await key('Enter', 13);
  await poll(() => evaluate(`!document.querySelector('.settings-page') && document.activeElement === document.querySelector('${editor}')`));
  assert.equal(await evaluate('document.querySelector(".project-view-nav [aria-current=page]")?.textContent'), '文档');
});
