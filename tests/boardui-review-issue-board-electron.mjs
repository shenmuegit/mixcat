import assert from 'node:assert/strict';
import test from 'node:test';
import { openBoarduiReviewFixture } from './boardui-review-electron-fixture.mjs';

test('117 and 123 keep the same revisioned Issue tree in the isolated Electron review', async t => {
  const { evaluate, poll, click, fill, rpc, screenshot } = await openBoarduiReviewFixture(t, 'issue-board');
  const board = '[data-board-view="board"]';
  const tree = '[data-board-view="tree"]';
  const detail = '.issue-board-detail';
  const form = detail + ' form';
  const filter = '.issue-board-filters select[aria-label="筛选状态"]';
  const sorter = '.issue-board-filters select[aria-label="排序"]';
  const column = status => `[data-issue-board-column="${status}"]`;
  const card = (id, view = board) => `${view} button[data-issue-open="${id}"]`;
  const text = selector => evaluate(`document.querySelector(${JSON.stringify(selector)})?.innerText ?? ''`);
  const focus = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).focus({ preventScroll: true })`);
  const active = selector => poll(() => evaluate(`document.activeElement.matches(${JSON.stringify(selector)})`));
  const resize = (width, height = 860, deviceScaleFactor = 1) => rpc('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor, mobile: false,
  });
  const settle = () => evaluate('Promise.all(document.getAnimations().map(animation => animation.finished.catch(() => {})))');
  const width = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect().width`);
  const position = keys => evaluate(`(${JSON.stringify(keys)}).map(key => {
    const element = document.querySelector('[data-board-scroll="' + key + '"]');
    return [element.scrollLeft, element.scrollTop];
  })`);
  const treeIdentity = () => evaluate(`Array.from(document.querySelectorAll('tr[data-issue-row]'), row =>
    [row.dataset.issueRow, row.dataset.parentId, row.dataset.depth])`);
  const resources = () => evaluate(`({
    resources: performance.getEntriesByType('resource').map(entry => entry.name),
    session: Object.entries(sessionStorage),
    local: Object.entries(localStorage).filter(([key]) => key !== 'mixcat.boardui-review.theme')
  })`);

  async function key(keyValue, windowsVirtualKeyCode) {
    for (const type of ['keyDown', 'keyUp']) {
      await rpc('Input.dispatchKeyEvent', { type, key: keyValue, code: keyValue, windowsVirtualKeyCode,
        ...(type === 'keyDown' && keyValue === 'Enter' ? { text: '\r' } : {}) });
    }
  }

  async function choose(selector, value) {
    await evaluate(`(() => {
      const option = document.querySelector(${JSON.stringify(selector)});
      option.value = ${JSON.stringify(value)};
      option.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
  }

  async function theme(value) {
    await choose('.review-toolbar select[aria-label="主题"]', value);
    await poll(() => evaluate(`document.documentElement.dataset.theme === '${value}'`));
  }

  async function switchView(label, shown) {
    await click('.issue-board-view-switch button', label);
    await poll(() => evaluate(`!document.querySelector(${JSON.stringify(shown)}).hidden`));
  }

  await poll(() => evaluate("location.hash.startsWith('#/') && !!document.querySelector('main .review-entry-id')"));
  await rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });

  async function openCase(hash, title) {
    await evaluate(`location.hash = ${JSON.stringify(hash)}`);
    await poll(() => evaluate(`document.querySelector('main .review-entry-id')?.innerText.startsWith(${JSON.stringify(hash.slice(2, 5))})`));
    assert.equal(await evaluate("document.querySelector('main h1')?.textContent"), title);
    assert.equal(await evaluate("document.querySelectorAll('[data-issue-board-column]').length"), 6);
  }

  await t.test('117 preserves historical IDs, refuses invalid transitions, and moves a child without reshaping the tree', async () => {
    await resize(1600);
    await theme('dark');
    await openCase('#/117/project-board', 'Issue 状态卡片与迁移');
    const initialEffects = await resources();
    assert.equal(await width(column('todo')), 240);
    assert.equal(await evaluate("document.querySelector('[data-issue-board-column] h3').getBoundingClientRect().height"), 36);
    assert.match(await text(column('closed')), /历史已关闭[\s\S]*T-014/);
    await screenshot('117-issue-board-wide.png');
    await switchView('树表', tree);
    const initialTree = await treeIdentity();
    assert(initialTree.some(([id, parent, depth]) => id === 'T-014' && parent === 'I-601' && depth === '1'));
    await switchView('看板', board);

    await click(card('I-101'));
    await active('[data-board-detail-heading]');
    assert.equal(await width(detail), 384);
    await click(detail + ' button', '更改状态');
    await choose(form + ' select', 'done');
    assert.match(await text(form), /父 Issue 还有未结束的子项/);
    assert.equal(await evaluate(`document.querySelector('${form} button[type=submit]').disabled`), true);
    await settle();
    await screenshot('117-issue-board-parent-guard.png');
    await key('Escape', 27);
    await active(detail + ' [data-board-start-edit]');
    await key('Escape', 27);
    await active(card('I-101'));
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(card('I-101'))}).closest('[data-issue-board-column]').dataset.issueBoardColumn`), 'todo');

    await click(card('T-014'));
    await click(detail + ' button', '更改状态');
    assert.match(await text(form), /请先重开祖先 I-601/);
    assert.equal(await evaluate(`document.querySelector('${form} button[type=submit]').disabled`), true);
    await click(form + ' button', '查看祖先 I-601');
    assert.match(await text(detail), /I-601[\s\S]*关闭上期发布跟踪/);
    await click(detail + ' button', '更改状态');
    assert.equal(await evaluate(`document.querySelector('${form} button[type=submit]').disabled`), true);
    await fill(form + ' textarea', '重开上期跟踪，复核安装校验单。');
    await click(form + ' button', '确认更改');
    await active(card('I-601'));
    assert.match(await text(column('closed')), /T-014/);
    assert.equal(await evaluate(`!!document.querySelector(${JSON.stringify(column('closed') + ' button[data-issue-open="I-601"]')})`), false);
    await click(card('T-014'));
    await click(detail + ' button', '更改状态');
    assert.doesNotMatch(await text(form), /请先重开祖先/);
    await key('Escape', 27);
    await key('Escape', 27);
    await active(card('T-014'));

    await click(card('I-102'));
    await click(detail + ' button', '更改状态');
    await choose(form + ' select', 'doing');
    assert.match(await text(column('doing') + ' .issue-board-target-label'), /目标状态 进行中/);
    await click(form + ' button', '确认更改');
    await poll(() => evaluate(`document.querySelector('${form} button[type=submit]')?.textContent === '保存中…'`));
    await active(card('I-102'));
    assert.match(await text(column('doing')), /I-102/);
    assert.doesNotMatch(await text(column('todo')), /I-102/);
    await switchView('树表', tree);
    assert.deepEqual(await treeIdentity(), initialTree);
    assert.match(await text('[data-issue-row="I-102"]'), /进行中/);

    await choose(filter, 'doing');
    assert.match(await text('[data-issue-row="I-101"]'), /待处理/);
    assert.equal(await evaluate("document.querySelector('[data-issue-row=I-101]').dataset.context"), 'true');
    await choose(filter, '');
    await settle();
    await screenshot('117-issue-tree-after-move.png');
    assert.deepEqual(await resources(), initialEffects);
  });

  await t.test('123 preserves three independent scroll positions, rolls back conflicting writes, and returns narrow focus', async () => {
    await resize(1600);
    await theme('light');
    await openCase('#/123/template-project-board', 'Issue 看板整页');
    const initialEffects = await resources();
    assert.equal(await width(column('doing')), 256);
    assert.equal(await evaluate("document.querySelector('.issue-board-topbar').getBoundingClientRect().height"), 48);
    assert.equal(await evaluate(`['todo', 'doing', 'blocked'].every(status => {
      const column = document.querySelector('[data-board-scroll="' + status + '"]');
      return column.scrollHeight > column.clientHeight;
    })`), true);
    const keys = ['columns', 'todo', 'doing', 'blocked'];
    await evaluate(`(() => {
      document.querySelector('[data-board-scroll="columns"]').scrollLeft = 80;
      for (const [status, top] of [['todo', 76], ['doing', 500], ['blocked', 52]]) {
        document.querySelector('[data-board-scroll="' + status + '"]').scrollTop = top;
      }
    })()`);
    await focus(card('I-208'));
    await key('ArrowUp', 38);
    await active(card('I-207'));
    const saved = await position(keys);
    assert(saved.every(([left, top]) => left > 0 || top > 0));
    await key('Enter', 13);
    await active('[data-board-detail-heading]');
    assert.equal(await width(detail), 400);
    await settle();
    await screenshot('123-issue-board-wide-detail.png');
    await key('Escape', 27);
    await active(card('I-207'));
    assert.deepEqual(await position(keys), saved);

    await evaluate(`(async () => {
      const source = document.querySelector(${JSON.stringify(card('I-207'))});
      window.issueBoardTestDrag = new DataTransfer();
      source.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: window.issueBoardTestDrag }));
      await new Promise(requestAnimationFrame);
    })()`);
    await evaluate(`document.querySelector(${JSON.stringify(column('blocked'))}).dispatchEvent(
      new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: window.issueBoardTestDrag }))`);
    await poll(async () => (await text(column('blocked') + ' .issue-board-target-label')).includes('目标状态 阻塞'));
    await evaluate(`(() => {
      document.querySelector(${JSON.stringify(column('blocked'))}).dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: window.issueBoardTestDrag }));
      delete window.issueBoardTestDrag;
    })()`);
    await poll(() => evaluate(`document.querySelector('${form} select')?.value === 'blocked'`));
    assert.match(await text(column('doing')), /I-207/);
    await click(form + ' button', '模拟并行编辑');
    await click(form + ' button', '确认更改');
    await poll(() => evaluate(`document.querySelector('${form} button[type=submit]')?.textContent === '保存中…'`));
    await active(card('I-207'));
    assert.match(await text('.issue-board-feedback'), /I-207 的版本已更新[\s\S]*保留「进行中」/);
    assert.match(await text(column('doing')), /I-207/);
    assert.doesNotMatch(await text(column('blocked')), /I-207/);
    assert.deepEqual(await position(keys), saved);
    await screenshot('123-issue-board-version-conflict.png');

    await resize(475, 820, 1.25);
    await theme('violet');
    await click('.review-motion-control input');
    await poll(() => evaluate("document.documentElement.dataset.reducedMotion === 'true'"));
    await choose(filter, 'doing');
    await choose(sorter, 'number');
    await click(card('I-207'));
    await active('[data-board-detail-heading]');
    assert.equal(await evaluate(`(() => {
      const work = document.querySelector('.issue-board-work').getBoundingClientRect();
      const drawer = document.querySelector('${detail}').getBoundingClientRect();
      return drawer.right <= work.right + .5 && drawer.left >= work.left && drawer.bottom <= work.bottom + .5
        && getComputedStyle(document.querySelector('${detail}')).position === 'absolute'
        && getComputedStyle(document.querySelector('${detail}')).animationName === 'none';
    })()`), true);
    assert.equal(await evaluate("document.querySelector('.issue-board-views').inert"), true);
    await settle();
    await screenshot('123-issue-board-narrow-overlay.png');
    await key('Escape', 27);
    await active(card('I-207'));
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(filter)}).value`), 'doing');
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(sorter)}).value`), 'number');
    assert.equal(await evaluate("document.querySelector('.issue-board-views').inert"), false);
    assert.deepEqual(await resources(), initialEffects);
  });
});
