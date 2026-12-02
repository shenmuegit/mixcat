import assert from 'node:assert/strict';
import test from 'node:test';
import { projectDirectory } from '../src/core/paths.ts';
import { openFeedFixture } from './feed-electron-fixture.mjs';

test('table headers sort visible Issue siblings without moving saved records', async t => {
  const writes = [];
  let project, firstParent, firstChild, secondChild, secondParent, otherChild;
  const app = await openFeedFixture(t, {
    onCommand(command) { if (command.type === 'update_project_item') writes.push(command.input); },
    nativeFactory() { assert.fail('Sorting an Issue must not start a Codex session'); },
    async prepare(engine, fixture) {
      ({ project } = (await engine.command({ type: 'create_project', root: projectDirectory(fixture, 'issue-project'), name: 'Issue 表头验收' })).snapshot.selected);
      const create = async (title, parentId, ownerId) => (await engine.command({ type: 'update_project_item', projectId: project.id,
        input: { operation: 'create', kind: 'issue', request_id: crypto.randomUUID(), title, parentId, ownerId } })).projectItem.item.id;
      const clock = t.mock.timers;
      clock.enable({ apis: ['Date'], now: new Date('2026-11-01T01:00:00Z') });
      try {
        firstParent = await create('Z 项目验收');
        clock.setTime(Date.parse('2026-11-02T01:00:00Z'));
        firstChild = await create('C 2 · 样例核对', firstParent, 'user');
        secondChild = await create('C 1 · 样例核对', firstParent, 'user');
        clock.setTime(Date.parse('2026-11-03T01:00:00Z'));
        secondParent = await create('A 项目验收');
        clock.setTime(Date.parse('2026-11-04T01:00:00Z'));
        otherChild = await create('C 3 · 样例核对', secondParent);
      } finally {
        clock.reset();
      }
    },
  });
  const { click, evaluate, fill, poll, rpc, screenshot } = app;
  const title = '.issue-table th:first-child';
  const time = '.issue-table th:last-child';
  const match = (selector, expression) => evaluate(`document.querySelector(${JSON.stringify(selector)})${expression}`);
  const focus = selector => match(selector, '.focus()');
  const readSort = selector => match(selector, ".getAttribute('aria-sort')");
  const active = selector => evaluate(`document.activeElement.matches(${JSON.stringify(selector)})`);
  const rows = () => evaluate("[...document.querySelectorAll('.issue-table [data-issue-row]')].map(row => row.dataset.issueRow)");
  const press = async (key, windowsVirtualKeyCode, modifiers = 0) => {
    for (const type of ['keyDown', 'keyUp']) await rpc('Input.dispatchKeyEvent', { type, key, code: key === ' ' ? 'Space' : key,
      windowsVirtualKeyCode, modifiers, ...(type === 'keyDown' && key === 'Enter' ? { text: '\r' } : {}) });
  };
  const manual = [firstParent, firstChild, secondChild, secondParent, otherChild];
  await click('.icon-rail button', '项目');
  await click('#sidebar-project-list button', project.name);
  await click('.project-view-nav button', 'Issue');
  await poll(async () => (await rows()).length === 5);
  assert.deepEqual(await rows(), manual);
  assert(await evaluate(`!!document.querySelector('${title} button')`), 'The formal title header exposes a keyboard-operable sort button');
  const indicators = selector => evaluate(`[...document.querySelectorAll('${selector} button svg')].map(icon => getComputedStyle(icon).rotate)`);
  assert.deepEqual(await indicators(title), ['180deg', 'none']);

  await focus(`${title} button`);
  await press('Enter', 13);
  assert.equal(await readSort(title), 'ascending');
  assert.equal(await readSort(time), null);
  assert.equal(await active(`${title} button`), true);
  assert.deepEqual(await indicators(title), ['180deg']);
  assert.deepEqual(await rows(), [secondParent, otherChild, firstParent, secondChild, firstChild]);
  await press(' ', 32);
  assert.equal(await readSort(title), 'descending');
  assert.deepEqual(await indicators(title), ['none']);
  assert.deepEqual(await rows(), [firstParent, firstChild, secondChild, secondParent, otherChild]);
  await press('Enter', 13);
  assert.equal(await readSort(title), null);
  assert.match(await match(`${title} button`, '.ariaLabel'), /当前为手动顺序/);
  assert.deepEqual(await rows(), manual);

  await click(`${time} button`);
  assert.equal(await readSort(time), 'ascending');
  assert.deepEqual(await rows(), manual);
  await press('Enter', 13);
  assert.equal(await readSort(time), 'descending');
  assert.equal(await active(`${time} button`), true);
  assert.deepEqual(await rows(), [secondParent, otherChild, firstParent, firstChild, secondChild]);
  await screenshot('issue-sort-update-wide.png');

  const owner = 'select[aria-label="筛选 Issue 负责人"]';
  await evaluate(`(() => { const select = document.querySelector(${JSON.stringify(owner)});
    select.value = 'user'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  const search = '.issue-search input';
  await fill(search, '样例核对');
  await poll(async () => JSON.stringify(await rows()) === JSON.stringify([firstParent, firstChild, secondChild]));
  assert.equal(await match(`[data-issue-row="${firstParent}"]`, ".classList.contains('is-ancestor')"), true);
  await click('[aria-label="清除负责人筛选"]');
  await poll(async () => (await rows()).length === 5);
  assert.equal(await match(search, '.value'), '样例核对');
  assert.equal(await readSort(time), 'descending');
  assert.deepEqual(writes, []);

  for (const [width, height] of [[1100, 720], [1280, 800]]) {
    await rpc('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await poll(() => evaluate(`innerWidth === ${width} && innerHeight === ${height}`));
    assert(await evaluate(`[...document.querySelectorAll('.issue-sort-button')].every(button => {
      const box = button.getBoundingClientRect();
      return box.width >= 32 && box.height >= 32;
    }) && document.documentElement.scrollWidth <= innerWidth`));
  }
  await rpc('Emulation.setDeviceMetricsOverride', { width: 880, height: 720, deviceScaleFactor: 1.25, mobile: false });
  await poll(() => evaluate('innerWidth === 880 && devicePixelRatio === 1.25'));
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  const compact = await evaluate(`(() => {
    const region = document.querySelector('.issue-table-scroll');
    const heading = document.querySelector('${title}');
    const button = heading.querySelector('button');
    const box = button.getBoundingClientRect();
    const before = heading.getBoundingClientRect().left;
    region.scrollLeft = region.scrollWidth;
    return { width: box.width, height: box.height, transition: getComputedStyle(button).transitionDuration,
      scrolled: region.scrollLeft > 0, pinnedOffset: Math.abs(heading.getBoundingClientRect().left - before) };
  })()`);
  assert(compact.width >= 32 && compact.height >= 32, JSON.stringify(compact));
  assert.equal(compact.transition, '0s');
  assert.equal(compact.scrolled, true);
  assert(compact.pinnedOffset <= 1, JSON.stringify(compact));
  await focus(`${time} button`);
  assert(await evaluate(`(() => {
    const region = document.querySelector('.issue-table-scroll');
    region.scrollLeft = region.scrollWidth;
    const date = region.querySelector('tbody td:last-child time');
    return date.getBoundingClientRect().right <= region.getBoundingClientRect().right;
  })()`));
  assert(await evaluate(`[...document.querySelectorAll('.issue-sort-button')].every(button => {
    const box = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
  })`), 'Both header buttons remain clickable at the end of horizontal scrolling');
  await press('Enter', 13);
  assert.equal(await readSort(time), null);
  await press(' ', 32);
  assert.equal(await readSort(time), 'ascending');
  await press('Enter', 13);
  assert.equal(await readSort(time), 'descending');
  assert.equal(await active(`${time} button`), true);
  await screenshot('issue-sort-update-125.png');

  const move = app.hold(command => command.type === 'update_project_item' && command.input.operation === 'move', { before: true });
  await focus(`[data-issue-id="${secondChild}"]`);
  await press('ArrowUp', 38, 1);
  await move.arrived;
  await focus(`${title} button`);
  assert.equal(await match(`${title} button`, '.ariaDisabled'), 'true');
  await press('Enter', 13);
  assert.equal(await readSort(title), null, 'A pending manual move keeps the previous sort until its result is visible');
  assert.equal(await readSort(time), 'descending');
  const searchRefresh = app.hold(command => command.type === 'search_project_items' && command.query.text === '样例核对', { before: true });
  move.release();
  await searchRefresh.arrived;
  await poll(async () => (await readSort(time)) === null && JSON.stringify(await rows()) ===
    JSON.stringify([firstParent, secondChild, firstChild, secondParent, otherChild]));
  searchRefresh.release();
  assert.equal(await match(search, '.value'), '样例核对');
  assert.equal(await active(`${title} button`), true);
  assert.deepEqual(writes.map(({ operation, id, parentId }) => ({ operation, id, parentId })),
    [{ operation: 'move', id: secondChild, parentId: firstParent }]);

  const original = (await app.engine.command({ type: 'get_project_item', projectId: project.id, itemId: otherChild })).projectItem.item;
  const updatedTitle = 'C 3 · 新的查找结果';
  await app.engine.command({ type: 'update_project_item', projectId: project.id,
    input: { operation: 'edit', id: otherChild, expected_revision: original.revision, title: updatedTitle, request_id: crypto.randomUUID() } });
  const olderList = app.hold(command => command.type === 'search_project_items' && !command.query.text, { before: true });
  await fill(search, '新的查找结果');
  await olderList.arrived;
  await poll(async () => JSON.stringify(await rows()) === JSON.stringify([secondParent, otherChild]));
  assert.equal(await match(`[data-issue-id="${otherChild}"] strong`, '.textContent'), updatedTitle,
    'A fresh match is rendered before an older unfiltered list is replaced');
  olderList.release();
});
