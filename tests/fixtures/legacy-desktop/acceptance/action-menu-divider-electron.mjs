import assert from 'node:assert/strict';
import test from 'node:test';
import { openFeedFixture } from './feed-electron-fixture.mjs';
import { projectDirectory } from '../src/core/paths.ts';

test('dangerous action dividers appear between menu groups and leave the actions reachable', async t => {
  let target, firstDocument, secondDocument;
  const commands = [];
  const app = await openFeedFixture(t, {
    onCommand: command => commands.push(command),
    async prepare(engine, fixture) {
      const create = name => engine.command({ type: 'create_project', name, root: projectDirectory(fixture, name) });
      await create('验收甲');
      target = (await create('验收乙')).snapshot.selected.project;
      const file = title => engine.command({ type: 'update_project_item', projectId: target.id,
        input: { operation: 'create', kind: 'document', title, body: '验收用正文', request_id: crypto.randomUUID() } });
      firstDocument = (await file('删除入口验收')).projectItem.item;
      secondDocument = (await file('相邻验收文档')).projectItem.item;
    },
  });
  const { click, evaluate, poll, pressKey: key, rpc, screenshot } = app;
  const projectMenu = '[role="menu"][aria-label="项目操作"]';
  const documentMenu = '[role="menu"][aria-label="文档操作"]';
  const more = 'button[aria-label="更多项目操作 · 验收甲"]';
  const documentRow = id => `[data-document-key="file:${id}"]`;
  const query = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const measure = selector => evaluate(`(async () => {
    const menu = ${query(selector)}, danger = menu.querySelector('.danger-button');
    await Promise.all(menu.getAnimations().map(animation => animation.finished.catch(() => {})));
    const line = getComputedStyle(danger,'::before');
    const before = danger.previousElementSibling;
    const gap = before ? danger.getBoundingClientRect().top - before.getBoundingClientRect().bottom : null;
    return { content: line.content, width: line.borderBlockStartWidth, color: line.borderBlockStartColor,
      textColor: getComputedStyle(menu).color, padding: getComputedStyle(menu).paddingInlineStart,
      beforeLine: before ? gap + parseFloat(line.top) : null,
      afterLine: before ? -parseFloat(line.top) - parseFloat(line.borderBlockStartWidth) : null,
      extraTabStops: menu.querySelectorAll('[tabindex="0"]:not([role="menuitem"])').length,
      actions: [...menu.querySelectorAll('[role="menuitem"]')].map(button => button.textContent.trim()) };
  })()`);
  const grouped = [];
  await rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
  await click('.icon-rail button[aria-label="项目"]');
  for (const [width, height, deviceScaleFactor] of [[1100, 720, 1], [880, 576, 1.25]]) {
    await rpc('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor, mobile: false });
    const forced = deviceScaleFactor > 1;
    await rpc('Emulation.setEmulatedMedia', { features: forced ? [{ name: 'forced-colors', value: 'active' }] : [] });
    await poll(() => evaluate(`innerWidth === ${width} && !!${query(more)}`));
    await click(more);
    await poll(() => evaluate(`document.activeElement === ${query(`${projectMenu} [role="menuitem"]`)}`));
    await key('ArrowDown', 'ArrowDown', 40);
    assert.equal(await evaluate('document.activeElement.textContent.trim()'), '删除项目');
    grouped.push({ forced, ...await measure(projectMenu) });
    await screenshot(`053-project-menu-${width}.png`);
    await click(more);
    await poll(() => evaluate(`!${query(projectMenu)}`));
    assert(await evaluate(`document.activeElement === ${query(more)}`));
  }
  await click(more);
  const projectReads = () => commands.filter(command => command.type === 'snapshot' && command.projectId === target.id && !command.background).length;
  const prior = projectReads();
  await click('.project-card', '验收乙');
  await poll(() => evaluate(`!${query(projectMenu)} && !!${query('.project-view-nav')}`));
  assert.equal(projectReads(), prior + 1);
  await click('.project-view-nav button', '文档');
  await poll(() => evaluate(`!!${query(documentRow(firstDocument.id))}`));
  const openDocumentMenu = async () => {
    const point = await evaluate(`(() => {
      const row = ${query(documentRow(firstDocument.id))}.getBoundingClientRect();
      return { x: row.x + row.width / 2, y: row.y + row.height / 2 };
    })()`);
    for (const type of ['mousePressed','mouseReleased']) await rpc('Input.dispatchMouseEvent', { type, ...point, button: 'right', clickCount: 1 });
    await poll(() => evaluate(`!!${query(documentMenu)}`));
  };
  await openDocumentMenu();
  const single = await measure(documentMenu);
  await screenshot('053-single-document-action.png');
  const documentReads = () => commands.filter(command => command.type === 'get_project_item' && command.itemId === secondDocument.id).length;
  const earlier = documentReads();
  await click(documentRow(secondDocument.id));
  await poll(() => evaluate(`!${query(documentMenu)} && ${query('.document-reading h1')}?.textContent === '相邻验收文档'`));
  assert.equal(documentReads(), earlier + 1);
  await openDocumentMenu();
  await click(`${documentMenu} [role="menuitem"]`, '删除');
  const confirmation = 'dialog[open][aria-label="确认删除文档"]';
  await poll(() => evaluate(`!!${query(confirmation)}`));
  await key('Escape', 'Escape', 27);
  await poll(() => evaluate(`!${query(confirmation)}`));
  assert(!commands.some(command => command.type === 'update_project_item' && command.input.operation === 'delete'));

  t.diagnostic(JSON.stringify({ grouped, single }));
  assert.deepEqual(single.actions, ['删除']);
  assert.equal(single.content, 'none', 'a single action has no preceding group divider');
  for (const group of grouped) {
    assert.deepEqual(group.actions, ['重命名', '删除项目']);
    assert.equal(group.width, '1px');
    assert.equal(group.padding, '8px');
    assert.equal(group.beforeLine, 4);
    assert.equal(group.afterLine, 4);
    assert.equal(group.extraTabStops, 0);
    if (group.forced) assert.equal(group.color, group.textColor);
  }
});
