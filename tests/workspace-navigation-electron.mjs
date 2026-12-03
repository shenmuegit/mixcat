import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { projectDirectory } from '../src/core/paths.ts';
import { openFeedFixture, createCollection, openCollection, reloadFeed } from './feed-electron-fixture.mjs';

const drawerToggle = 'button[aria-controls=workspace-sidebar-content]';

test('080 restores each module drawer position and distinguishes rail selection from focus', async t => {
  const rows = 24, collectionCount = 65;
  const f = await openFeedFixture(t, { async prepare(engine, fixture) {
    let revision = 0;
    for (let i = 1; i <= rows; i++) {
      await engine.command({ type: 'create_project', name: `抽屉验收项目 ${i}`, root: projectDirectory(fixture, `project-${i}`) });
      const note = await engine.command({ type: 'update_note', input: { operation: 'create', request_id: `note-${i}`,
        expected_revision: revision, title: `抽屉验收笔记 ${i}`, body: `笔记正文 ${i}` } });
      revision = note.notes.revision;
    }
    for (let i = 1; i <= collectionCount; i++) await createCollection({ engine }, `抽屉验收采集 ${i}`);
  } });
  const go = label => f.click(`.icon-rail button[aria-label="${label}"]`);
  const projects = '#sidebar-project-list li', notes = '.sidebar-note-list li', collections = '.sidebar-feed-item';
  const drawer = '#workspace-sidebar-content';
  const count = (selector, expected = rows) => f.poll(() => f.evaluate(`document.querySelectorAll(${JSON.stringify(selector)}).length === ${expected}`));
  const scrollTop = () => f.evaluate(`document.querySelector('${drawer}').scrollTop`);
  const wheel = async deltaY => {
    const point = await f.evaluate(`(() => {
      const bounds = document.querySelector('${drawer}').getBoundingClientRect();
      return { x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 };
    })()`);
    await f.rpc('Input.dispatchMouseEvent', { type: 'mouseWheel', ...point, deltaX: 0, deltaY });
  };
  const scroll = async amount => {
    const before = await scrollTop();
    await wheel(amount);
    await f.poll(async () => (await scrollTop()) > before + 30);
    await f.evaluate('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))');
    return await scrollTop();
  };
  const samePosition = async (expected, label) => {
    const actual = await scrollTop();
    assert(Math.abs(actual - expected) < 1, `${label} expected offset ${expected}, got ${actual}`);
  };
  const changeDrawer = async key => {
    const expanded = await f.evaluate(`document.querySelector('${drawerToggle}').getAttribute('aria-expanded')`);
    await f.evaluate(`document.querySelector('${drawerToggle}').focus()`);
    await f.pressKey(key, key === ' ' ? 'Space' : 'Enter', key === ' ' ? 32 : 13);
    await f.poll(() => f.evaluate(`document.querySelector('${drawerToggle}').getAttribute('aria-expanded') !== ${JSON.stringify(expanded)}`));
  };

  await f.rpc('Emulation.setDeviceMetricsOverride', { width: 1460, height: 960, deviceScaleFactor: 1, mobile: false });
  await go('项目'); await count(projects);
  await f.poll(() => f.evaluate('document.querySelector(".workspace-sidebar").getBoundingClientRect().width === 220'));
  const wideProjects = await scroll(140);
  await changeDrawer('Enter');
  await f.poll(() => f.evaluate('document.querySelector(".workspace-sidebar").getBoundingClientRect().width === 32'));
  await changeDrawer(' ');
  await f.poll(() => f.evaluate('document.querySelector(".workspace-sidebar").getBoundingClientRect().width === 220'));
  await samePosition(wideProjects, 'wide project list after reopening');
  await go('知识库'); await samePosition(0, 'initial knowledge list');
  await go('项目'); await count(projects); await samePosition(wideProjects, 'wide project list');

  await f.rpc('Emulation.setDeviceMetricsOverride', { width: 880, height: 576, deviceScaleFactor: 1.25, mobile: false });
  await f.rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await f.poll(() => f.evaluate('innerWidth === 880 && innerHeight === 576 && devicePixelRatio === 1.25 && !!document.querySelector(".app-shell-compact")'));
  await changeDrawer(' ');
  const narrowProjects = await scroll(200);
  await changeDrawer('Enter');
  await changeDrawer(' '); await samePosition(narrowProjects, 'narrow project list after reopening');
  await changeDrawer('Enter');
  await go('笔记'); await count(notes);
  assert(await f.evaluate(`document.querySelector('${drawer}').inert`));
  await changeDrawer(' ');
  await samePosition(0, 'first opened note list');
  const narrowNotes = await scroll(380);
  await go('知识库'); await samePosition(0, 'short list after Notes');
  await go('项目'); await count(projects); await samePosition(narrowProjects, 'narrow project list');
  await go('笔记'); await count(notes); await samePosition(narrowNotes, 'narrow note list');
  await go('设置');
  assert(await f.evaluate('!document.querySelector(".workspace-sidebar").getClientRects().length'));
  await go('笔记'); await count(notes); await samePosition(narrowNotes, 'note list after Settings');

  await go('信息流'); await count(collections, 50);
  const firstPageEnd = await f.evaluate(`(() => { const list = document.querySelector('${drawer}'); return list.scrollHeight - list.clientHeight; })()`);
  await f.click('.sidebar-feed-list .button', '加载更多采集');
  await count(collections, collectionCount);
  const feedPosition = await scroll(470);
  assert(feedPosition > firstPageEnd, 'the saved position requires the second page of collections');
  await go('项目');
  const late = f.hold(command => command.type === 'list_feed_collections', { before: true });
  await go('信息流'); await late.arrived;
  assert.equal(await f.evaluate('document.querySelectorAll(".sidebar-feed-item").length'), 0);
  await go('知识库'); late.release();
  await go('信息流'); await count(collections, collectionCount); await samePosition(feedPosition, 'feed after leaving a delayed list');

  await go('笔记');
  const interrupted = f.hold(command => command.type === 'list_feed_collections', { before: true });
  await go('信息流'); await interrupted.arrived;
  await wheel(120);
  await f.evaluate('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))');
  interrupted.release(); await count(collections, collectionCount);
  await samePosition(0, 'manual scroll intent during a pending restore');

  await go('项目'); await count(projects);
  await f.evaluate('document.querySelector(".icon-rail [aria-current=page]").focus()');
  await f.pressKey('Tab', 'Tab', 9);
  for (const theme of ['dark', 'light', 'violet']) {
    await f.evaluate(`document.documentElement.dataset.theme=${JSON.stringify(theme)}`);
    const styles = await f.evaluate(`(() => {
      const current = document.querySelector('.icon-rail [aria-current=page]'), focus = document.activeElement;
      const selected = getComputedStyle(current), focused = getComputedStyle(focus);
      const sample = document.body.appendChild(document.createElement('span'));
      const color = name => { sample.style.color = 'var(--theme-' + name + ')'; return getComputedStyle(sample).color; };
      const palette = { accent: color('accent'), background: color('accent-bg') }; sample.remove();
      const bounds = current.getBoundingClientRect();
      return { selected: current.getAttribute('aria-label'), focus: focus.getAttribute('aria-label'), focusVisible: focus.matches(':focus-visible'),
        selectedFill: selected.backgroundColor, selectionForeground: selected.color, focusFill: focused.backgroundColor,
        ring: [focused.outlineStyle, focused.outlineWidth, focused.outlineOffset, focused.outlineColor], size: [bounds.width, bounds.height],
        duration: focused.transitionDuration, palette };
    })()`);
    assert.equal(styles.selected, '项目'); assert.equal(styles.focus, '信息流'); assert(styles.focusVisible);
    assert.equal(styles.selectedFill, styles.palette.background);
    assert.equal(styles.selectionForeground, styles.palette.accent);
    assert.notEqual(styles.focusFill, styles.selectedFill);
    assert.deepEqual(styles.ring, ['solid', '2px', '-2px', styles.palette.accent]);
    assert.deepEqual(styles.size, [34, 38]); assert.equal(styles.duration, '0s');
    await f.screenshot(`080-drawer-125-${theme}.png`);
  }
  await f.rpc('Emulation.setEmulatedMedia', { features: [{ name: 'forced-colors', value: 'active' }] });
  await f.pressKey('Tab', 'Tab', 9, 8);
  const forcedFocus = await f.evaluate(`(() => {
    const active = document.activeElement, style = getComputedStyle(active);
    return { selected: active.getAttribute('aria-current'), focused: active.matches(':focus-visible'),
      outline: style.outlineWidth, distinct: style.outlineColor !== style.backgroundColor, duration: style.transitionDuration };
  })()`);
  assert.deepEqual(forcedFocus, { selected: 'page', focused: true, outline: '2px', distinct: true, duration: '0s' });
});

test('076 desktop pages keep their gutters and actions at the supported window sizes', async t => {
  const f = await openFeedFixture(t);
  await f.rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
  const sizes = [
    { width: 1460, height: 960, scale: 1, sidebar: 220 },
    { width: 1280, height: 800, scale: 1, sidebar: 220 },
    { width: 1150, height: 800, scale: 1, sidebar: 180 },
    { width: 1100, height: 720, scale: 1, sidebar: 32 },
    { width: 880, height: 576, scale: 1.25, sidebar: 32 },
  ];
  const pages = [
    { label: '项目', gutter: '.project-home', action: '.project-home > .page-heading button' },
    { label: '笔记', gutter: '.notes-toolbar', action: '.notes-empty button' },
    { label: '信息流', gutter: '.feed-workspace', action: '.feed-workspace .page-heading button' },
    { label: '设置', gutter: '.settings-page', action: '.settings-navigation button[aria-current=page]' },
    { label: '知识库', gutter: '.pending-page', action: null },
  ];
  for (const { width, height, scale, sidebar } of sizes) {
    const compact = sidebar === 32;
    const reduced = scale > 1;
    await f.rpc('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: false });
    await f.rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: reduced ? 'reduce' : 'no-preference' }] });
    await f.poll(() => f.evaluate(`innerWidth === ${width} && innerHeight === ${height} && devicePixelRatio === ${scale}`));
    for (const { label, gutter, action } of pages) {
      await f.click(`.icon-rail button[aria-label="${label}"]`);
      await f.poll(() => f.evaluate(`(() => {
        const page = document.querySelector('${gutter}');
        if (!page?.getClientRects().length) return false;
        const action = ${JSON.stringify(action)};
        if (!action) return true;
        const control = document.querySelector(action);
        if (!control || control.disabled) return false;
        const rect = control.getBoundingClientRect();
        return rect.top >= 0 && rect.bottom <= innerHeight && rect.left >= 0 && rect.right <= innerWidth
          && control.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
      })()`)).catch(cause => { throw new Error(`Expected the ${label} page and its primary action at ${width}×${height}, ${scale}×`, { cause }); });
      const styles = await f.evaluate(`(() => {
        const gutter = getComputedStyle(document.querySelector('${gutter}'));
        return { start: gutter.paddingInlineStart, end: gutter.paddingInlineEnd,
          title: document.querySelector('.window-titlebar').getBoundingClientRect().height,
          overflow: Math.max(document.body.scrollWidth, document.documentElement.scrollWidth) - innerWidth };
      })()`);
      assert.deepEqual(styles, { start: '24px', end: '24px', title: 32, overflow: 0 }, `${label} at ${width}×${height}, ${scale}×`);
      if (label === '笔记') {
        const inset = await f.evaluate(`(() => {
          const map = document.querySelector('.notes-map-pane').getBoundingClientRect();
          const controls = document.querySelector('.notes-map-actions').getBoundingClientRect();
          return [controls.left - map.left, map.right - controls.right];
        })()`);
        assert.deepEqual(inset, [24, 24]);
      } else {
        assert.equal(await f.evaluate(`getComputedStyle(document.querySelector('${gutter}')).paddingBlockStart`), '24px');
      }
      if (label === '设置') {
        assert(await f.evaluate(`!document.querySelector('${drawerToggle}')`));
        continue;
      }
      await f.poll(() => f.evaluate(`document.querySelector('.workspace-sidebar').getBoundingClientRect().width === ${sidebar}`));
      if (label !== '项目' || !compact) continue;
      const mainBounds = () => f.evaluate(`(() => {
        const { x, width } = document.querySelector('.project-home').getBoundingClientRect();
        return [x, width];
      })()`);
      const before = await mainBounds();
      await f.click(drawerToggle);
      await f.poll(() => f.evaluate(`document.querySelector('${drawerToggle}').getAttribute('aria-expanded') === 'true'`));
      assert.deepEqual(await mainBounds(), before);
      const durations = await f.evaluate(`['.workspace-sidebar', '.workspace-sidebar-backdrop'].map(selector =>
        getComputedStyle(document.querySelector(selector)).animationDuration)`);
      assert.deepEqual(durations, reduced ? ['0s', '0s'] : ['0.18s', '0.18s'], `${width}×${height}, ${scale}×`);
      if (reduced) {
        await f.screenshot('076-project-drawer-125.png');
        await f.click('.workspace-sidebar-backdrop');
      } else await f.pressKey('Escape', 'Escape', 27);
      await f.poll(() => f.evaluate(`document.activeElement === document.querySelector('${drawerToggle}')
        && document.activeElement.getAttribute('aria-expanded') === 'false'`));
    }
    if (reduced) {
      await f.click('.icon-rail [aria-label=信息流]');
      await f.screenshot('076-feed-125.png');
    }
  }
});

test('document creation feedback follows the confirmed write when a reply is lost', async t => {
  const isCreate = command => command.type === 'update_project_item' && command.input.kind === 'document' && command.input.operation === 'create';
  const attempts = [], receipts = [];
  const f = await openFeedFixture(t, {
    onCommand(command, id) { if (isCreate(command)) attempts.push({ id, requestId: command.input.request_id }); },
    inspectCommands(receipt) { receipts.push({ id: receipt.id, status: receipt.status, itemId: receipt.result?.projectItem?.item.id }); return receipt; }
  });
  const root = projectDirectory(f.fixture, 'document-creation');
  const { project: { id: projectId } } = (await f.engine.command({ type: 'create_project', root, name: '新建文档反馈验收' })).snapshot.selected;
  const { item: existing } = (await f.engine.command({ type: 'update_project_item', projectId, input: { request_id: 'existing-document', operation: 'create', kind: 'document', title: '已有文档', body: '原内容' } })).projectItem;
  const documentsPath = projectDirectory(root, 'docs');
  for (let index = 1; index <= 32; index++) writeFileSync(join(documentsPath, `验收资料 ${index}.md`), `验收正文 ${index}`);
  const listDocuments = async () => (await f.engine.command({ type: 'search_project_items', projectId, query: { kind: 'document', limit: 100 } })).projectItems.items;
  const diskDocuments = () => readdirSync(documentsPath).filter(name => name.endsWith('.md'));
  const create = () => f.click('.management-actions button', '新建文档');
  const activeFile = id => f.evaluate(`document.querySelector('.document-file.is-selected')?.dataset.documentKey === ${JSON.stringify(`file:${id}`)}`);
  const globalError = () => f.evaluate("document.querySelector('.error-banner')?.textContent ?? ''");

  await reloadFeed(f);
  await f.rpc('Emulation.setDeviceMetricsOverride', { width: 1100, height: 720, deviceScaleFactor: 1, mobile: false });
  await f.click('.icon-rail button[aria-label=项目]');
  await f.click('.project-card', '新建文档反馈验收');
  await f.click('.project-view-nav button', '文档');
  const before = (await listDocuments()).length;
  const beforeFiles = diskDocuments().length;
  f.rejectCommitted(isCreate);
  await create();
  const recovered = await f.poll(async () => {
    const receipt = receipts.find(value => value.id === attempts[0]?.id && value.status === 'succeeded');
    return receipt && await activeFile(receipt.itemId) && receipt.itemId;
  });
  assert.equal(attempts.length, 1);
  assert.equal((await listDocuments()).length, before + 1);
  assert.equal(diskDocuments().length, beforeFiles + 1);
  await f.screenshot('069-document-confirmed-after-lost-reply.png');
  assert.equal(await globalError(), '');
  await f.fill('.document-editing [aria-label=工作项标题]', '回执核对后的文档');
  const saved = await f.poll(async () => {
    const item = (await listDocuments()).find(doc => doc.id === recovered);
    return item?.title === '回执核对后的文档' && item;
  });
  await f.fill('.document-editing [aria-label=工作项正文]', '回执核对后继续编辑');
  await f.poll(() => readFileSync(join(root, saved.path), 'utf8').includes('回执核对后继续编辑'));
  assert.equal(await globalError(), '');

  const delayed = f.hold(isCreate, { before: true });
  f.rejectNext(isCreate, '创建消息在写入前丢失');
  await create();
  await delayed.arrived;
  await f.click('.project-view-nav button', 'Issue');
  delayed.release();
  await f.poll(() => receipts.some(value => value.id === attempts[1]?.id && value.status === 'unknown'));
  await f.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
  assert.equal(await f.evaluate("[...document.querySelectorAll('[role=alert]')].some(alert=>alert.textContent.includes('文档创建'))"), false);
  assert.equal(await globalError(), '');
  await f.click('.project-view-nav button', '文档');
  const createFeedback = () => f.evaluate("document.querySelector('.document-workspace .management-list [role=alert]')?.textContent");
  const unresolved = await f.poll(createFeedback);
  assert.match(unresolved, /尚未确认.*新建文档.*重试/);
  assert(await activeFile(recovered));
  await f.click(`[data-document-key="file:${existing.id}"]`);
  await f.poll(() => activeFile(existing.id));
  assert.equal(await createFeedback(), unresolved);
  assert.equal((await listDocuments()).length, before + 1);
  assert.equal(diskDocuments().length, beforeFiles + 1);
  await f.screenshot('069-document-create-unconfirmed.png');

  await f.poll(() => f.evaluate(`(() => {
    const list = document.querySelector('.document-workspace .management-list');
    list.scrollTop = list.scrollHeight;
    return list.scrollTop > 80;
  })()`));
  const heldDirectory = join(root, 'fixture-existing-documents');
  renameSync(documentsPath, heldDirectory);
  try {
    writeFileSync(documentsPath, 'temporary fixture blocker');
    await create();
    await f.poll(() => receipts.some(value => value.id === attempts[2]?.id && value.status === 'failed'));
    await f.poll(async () => /文档创建失败.*新建文档.*重试/.test(await createFeedback() ?? ''));
  } finally {
    if (existsSync(documentsPath)) unlinkSync(documentsPath);
    renameSync(heldDirectory, documentsPath);
  }
  assert.equal(await globalError(), '');
  assert.equal((await listDocuments()).length, before + 1);
  assert.equal(diskDocuments().length, beforeFiles + 1);
  assert(await f.evaluate(`(() => {
    const list = document.querySelector('.document-workspace .management-list');
    const feedback = list.querySelector('[role=alert]').getBoundingClientRect();
    const viewport = list.getBoundingClientRect();
    return list.scrollTop > 80 && list.scrollWidth <= list.clientWidth && feedback.top >= viewport.top && feedback.bottom <= viewport.bottom;
  })()`), 'creation feedback remains visible while the document list is scrolled');
  await f.screenshot('069-document-create-local-failure.png');

  const previousFailure = await createFeedback();
  const retry = f.hold(isCreate, { before: true });
  await create();
  await retry.arrived;
  assert.equal(await createFeedback(), previousFailure, 'keep the existing creation feedback until the retry is confirmed');
  retry.release();
  await f.poll(async () => {
    const docs = await listDocuments();
    return docs.length === before + 2 && !await createFeedback();
  });
  assert.equal(attempts.length, 4);
  assert.equal(attempts[1].requestId, attempts[2].requestId);
  assert.equal(attempts[2].requestId, attempts[3].requestId);
  assert.equal(diskDocuments().length, beforeFiles + 2);
  assert.equal(await globalError(), '');
});

test('document save feedback follows its own file and retries through the editor', async t => {
  let onNativeRequest;
  const responses = [];
  const f = await openFeedFixture(t, { nativeFactory(options) {
    onNativeRequest = options.onRequest;
    return {
      async connect() {}, async close() {}, async rpc() { return { data: [], nextCursor: null }; },
      respond(id, result) { responses.push({ id, result }); }
    };
  } });
  const root = projectDirectory(f.fixture, 'document-feedback-project');
  const { project: { id: projectId } } = (await f.engine.command({ type: 'create_project', root, name: '保存反馈项目', template: 'content-creation' })).snapshot.selected;
  async function create(title) {
    const input = { request_id: crypto.randomUUID(), operation: 'create', kind: 'document', title, body: '保存反馈验收正文' };
    return (await f.engine.command({ type: 'update_project_item', projectId, input })).projectItem.item;
  }
  const first = await create('文档甲');
  const second = await create('文档乙');
  const notice = '.document-save-notice';
  const titleField = '.document-editing textarea.document-title';
  const titleOf = async id => (await f.engine.command({ type: 'get_project_item', projectId, itemId: id })).projectItem.item.title;
  const expectError = error => f.poll(() => f.evaluate(`document.querySelector('${notice}')?.textContent.includes(${JSON.stringify(error)})`));
  const open = id => f.click(`[data-document-key="file:${id}"]`);
  async function rejectEdit(item, reason) {
    await f.click('.item-detail-heading button', '编辑');
    await f.poll(() => f.evaluate(`!!document.querySelector('${titleField}')`));
    f.rejectNext(command => command.type === 'update_project_item' && command.input.operation === 'edit' && command.input.id === item.id, reason);
    await f.fill(titleField, item.title + '修订');
    await expectError(reason);
    assert.equal(await titleOf(item.id), item.title);
  }
  await f.engine.command({ type: 'catalog', projectId });
  onNativeRequest({ id: 'approval-during-document-save', method: 'item/commandExecution/requestApproval', params: { command: '读取验收说明' } });
  await reloadFeed(f);
  await f.click('.icon-rail button[aria-label=项目]');
  await f.click('.project-card', '保存反馈项目');
  await f.click('.project-view-nav button', '文档');
  await open(first.id);
  const beforeFailure = Date.now();
  await rejectEdit(first, '首份文档暂时无法写入');
  await f.evaluate(`Promise.all(document.querySelector('${notice}').getAnimations().map(animation=>animation.finished.catch(()=>{})))`);
  await f.screenshot('document-save-feedback.png');
  const observedAt = await f.evaluate(`document.querySelector('${notice} time')?.dateTime`);
  assert(Date.parse(observedAt) >= beforeFailure && Date.parse(observedAt) <= Date.now());
  await open(second.id);
  await f.poll(() => f.evaluate("document.querySelector('.document-reading')?.textContent.includes('文档乙')"));
  assert(await f.evaluate(`!document.querySelector('${notice}')`));
  await rejectEdit(second, '第二份文档暂时无法写入');
  await open(first.id);
  await expectError('首份文档暂时无法写入');
  assert(!await f.evaluate(`document.querySelector('${notice}').textContent.includes('Error invoking remote method')`));
  assert.match(await f.evaluate(`document.querySelector('${notice}').textContent`), /文档甲修订/);
  assert.equal(await f.evaluate(`document.querySelector('${notice} time').dateTime`), observedAt);
  const creating = f.hold(command => command.type === 'update_project_item' && command.input.operation === 'create', { before: true });
  await f.click('.management-actions button', '新建文档');
  await creating.arrived;
  await f.poll(() => f.evaluate("document.querySelector('.document-editing [aria-label=工作项正文]')?.getAttribute('contenteditable') === 'false'"));
  await f.click(`${notice} button`, '打开原位置');
  assert.match(await f.evaluate(`document.querySelector('${notice} [role=status]')?.textContent`) ?? '', /暂时无法定位/);
  assert.match(await f.evaluate(`document.querySelector('${notice} [role=alert]')?.textContent`), /首份文档暂时无法写入/);
  await f.screenshot('document-location-unavailable.png');
  creating.release();
  await f.poll(() => f.evaluate("document.querySelector('.document-file.is-selected')?.textContent.includes('未命名')"));
  await open(first.id);
  await expectError('首份文档暂时无法写入');
  await f.click(`${notice} button`, '打开原位置');
  await f.poll(() => f.evaluate("document.activeElement.matches('.document-editing [aria-label=工作项正文]')"));
  assert(await f.evaluate(`!document.querySelector('${notice} [role=status]')`));
  assert.equal(await f.evaluate(`document.querySelector('${notice} time').dateTime`), observedAt);
  await f.click(`${notice} button`, '重试保存');
  await f.poll(async () => await titleOf(first.id) === '文档甲修订' && await f.evaluate(`!document.querySelector('${notice}')`));
  assert.deepEqual(responses, []);
  await f.click('.project-view-nav button', '工作流');
  await f.click('.conversation-node h3');
  await f.poll(() => f.evaluate("document.querySelector('.session-pane .native-request')?.textContent.includes('读取验收说明')"));
  await f.click('.session-pane .native-request button', '批准这次操作');
  await f.poll(() => f.evaluate("!document.querySelector('.session-pane .native-request')"));
  assert.deepEqual(responses, [{ id: 'approval-during-document-save', result: { decision: 'accept' } }]);
  await f.click('.project-view-nav button', '文档');
  await open(second.id);
  await expectError('第二份文档暂时无法写入');
  const { item: currentSecond } = (await f.engine.command({ type: 'get_project_item', projectId, itemId: second.id })).projectItem;
  assert.equal(currentSecond.title, '文档乙');
  writeFileSync(join(root, currentSecond.path), '保留外部写入的正文');
  await f.click(`${notice} button`, '重试保存');
  try {
    await f.poll(() => f.evaluate("Array.from(document.querySelectorAll('.draft-conflict p')).some(line => /保存发生冲突|版本冲突/.test(line.textContent))"));
  } catch {
    await f.screenshot('document-conflict-failure.png');
    const feedback = await f.evaluate("[...document.querySelectorAll('.management-detail [role=alert]')].map(element => element.textContent.slice(0, 280))");
    assert.fail(`Expected an external-edit conflict with its reason. Visible feedback: ${JSON.stringify(feedback)}`);
  }
  assert(!await f.evaluate(`!!document.querySelector('${notice} button')`));
  assert.equal((await f.engine.command({ type: 'get_project_item', projectId, itemId: second.id })).projectItem.item.body, '保留外部写入的正文');
});

test('project list collapses from the keyboard and the create dialog keeps its actions in view', async t => {
  const f = await openFeedFixture(t);
  await f.click('.icon-rail button[aria-label=项目]');
  const toggle = drawerToggle;
  await f.poll(() => f.evaluate(`!!document.querySelector('${toggle}')`), 20);
  await f.evaluate(`document.querySelector('${toggle}').focus()`);
  for (const type of ['keyDown', 'keyUp']) await f.rpc('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, ...(type === 'keyDown' ? { text: '\r' } : {}) });
  await f.poll(() => f.evaluate(`document.querySelector('${toggle}').getAttribute('aria-expanded') === 'false' && document.querySelector('.workspace-sidebar').getBoundingClientRect().width === 32`));
  assert(await f.evaluate(`document.activeElement === document.querySelector('${toggle}') && document.querySelector('#workspace-sidebar-content').inert`));
  await f.click(toggle);
  await f.poll(() => f.evaluate(`document.querySelector('${toggle}').getAttribute('aria-expanded') === 'true'`));
  await f.click('button', '新建项目');
  await f.poll(() => f.evaluate('document.querySelector("dialog[open]").getBoundingClientRect().width === 640'));
  assert(await f.evaluate('!!document.querySelector("dialog[open] button[aria-label=关闭新建项目] svg")'));
  await f.rpc('Emulation.setDeviceMetricsOverride', { width: 880, height: 464, deviceScaleFactor: 1.25, mobile: false });
  await f.poll(() => f.evaluate(`(() => {
    const body = document.querySelector('.project-create-body'), dialog = body.closest('dialog'), footer = dialog.querySelector('.modal-actions');
    return innerHeight === 464 && body.scrollHeight > body.clientHeight && footer.getBoundingClientRect().bottom < dialog.getBoundingClientRect().bottom;
  })()`));
  await f.click('dialog button[aria-label=关闭新建项目]');
  await f.rpc('Emulation.clearDeviceMetricsOverride');
  await createCollection(f, '保留宽窗执行结果');
  await f.click('.icon-rail [aria-label=信息流]');
  await openCollection(f, '保留宽窗执行结果');
  await f.click('.feed-results-trigger');
  await f.poll(() => f.evaluate('!!document.querySelector(".feed-result-drawer[open]:not(:modal)")'));
  await f.click('.icon-rail [aria-label=项目]');
  await f.rpc('Emulation.setDeviceMetricsOverride', { width: 1100, height: 720, deviceScaleFactor: 1, mobile: false });
  await f.poll(() => f.evaluate('innerWidth === 1100 && !!document.querySelector(".app-shell-compact")'));
  assert(await f.evaluate(`document.querySelector('${drawerToggle}').getAttribute('aria-expanded') === 'false'`), 'a compact viewport starts with the overlay closed');
  const workBounds = await f.evaluate('document.querySelector(".workspace-shell").getBoundingClientRect().toJSON()');
  await f.click(drawerToggle);
  await f.poll(() => f.evaluate(`document.querySelector('${drawerToggle}').getAttribute('aria-expanded') === 'true'`));
  assert.equal((await f.evaluate('document.querySelector(".workspace-shell").getBoundingClientRect().toJSON()')).width, workBounds.width);
  assert(await f.evaluate('document.querySelector(".workspace-shell").inert'));
  await f.screenshot('compact-workspace-drawer.png');
  for (const type of ['keyDown', 'keyUp']) await f.rpc('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await f.poll(() => f.evaluate(`document.activeElement === document.querySelector('${drawerToggle}') && document.activeElement.getAttribute('aria-expanded') === 'false' && !document.querySelector('.workspace-shell').inert`));
});

test('standard project entry points keep document and issue navigation, read retry and focus', async t => {
  const f = await openFeedFixture(t);
  const root = projectDirectory(f.fixture, 'project-navigation');
  const project = (await f.engine.command({ type: 'create_project', root, name: '导航验收项目' })).snapshot.selected.project;
  const create = (kind, title, path, parentId) => f.engine.command({ type: 'update_project_item', projectId: project.id, input: {
    request_id: crypto.randomUUID(), operation: 'create', kind, title, body: '导航验证正文', ...(path ? { path } : {}), ...(parentId ? { parentId } : {}),
  } });
  const longTitle = '工作事项总览' + '窄窗下仍可找到原始工作项'.repeat(8);
  const grandparent = (await create('todo', longTitle)).projectItem.item;
  const parent = (await create('todo', '调查阶段', undefined, grandparent.id)).projectItem.item;
  const issue = (await create('todo', '同名资料', undefined, parent.id)).projectItem.item;
  const doc = (await create('document', '同名资料', 'docs/参考/甲/乙/同名资料.md')).projectItem.item;
  const other = projectDirectory(f.fixture, 'other-navigation');
  await f.engine.command({ type: 'create_project', root: other, name: '另一个项目' });
  await reloadFeed(f);
  const key = async (value, code, virtualKey, modifiers = 0) => {
    for (const type of ['keyDown', 'keyUp']) await f.rpc('Input.dispatchKeyEvent', { type, key: value, code, windowsVirtualKeyCode: virtualKey, modifiers });
  };
  await f.click('.icon-rail button[aria-label=项目]');
  for (const modifier of [2, 4]) await key('k', 'KeyK', 75, modifier);
  assert(await f.evaluate(`!document.querySelector('[aria-label="命令面板"],.command-palette,[aria-keyshortcuts*="Control+K"]')`));
  const more = 'button[aria-label="更多项目操作 · 导航验收项目"]';
  const menu = '[role=menu][aria-label=项目操作]';
  assert(await f.evaluate(`!!document.querySelector('${more}')`), 'the project card exposes its own More button');
  assert(await f.evaluate(`(() => {
    const grid = document.querySelector('.project-grid');
    return grid.scrollWidth <= grid.clientWidth && [...grid.querySelectorAll('.project-card-entry')].every(entry =>
      entry.querySelector('.project-card').getBoundingClientRect().width <= entry.clientWidth + 1);
  })()`), 'long project paths do not widen cards past their grid cells');
  await f.evaluate(`document.querySelector('${more}').focus()`);
  for (const type of ['keyDown','keyUp']) await f.rpc('Input.dispatchKeyEvent', { type, key:'Enter', code:'Enter', windowsVirtualKeyCode:13, ...(type==='keyDown'?{text:'\r'}:{}) });
  await f.poll(() => f.evaluate(`document.querySelector('${more}').getAttribute('aria-expanded') === 'true' && document.activeElement?.textContent === '重命名'`));
  assert(await f.evaluate(`(() => { const rect = document.querySelector('${menu}').getBoundingClientRect(), button = document.querySelector('${more}').getBoundingClientRect(); return rect.width === 208 && Math.abs(rect.right - button.right) < 1; })()`));
  await f.evaluate(`Promise.all([...document.querySelectorAll('.project-card, ${menu}')].flatMap(element => element.getAnimations().map(animation => animation.finished.catch(() => {}))))`);
  await f.screenshot('project-more-menu.png');
  await f.click(`${menu} button`, '重命名');
  await f.click('dialog button', '取消');
  await f.poll(() => f.evaluate(`!document.querySelector('dialog:modal') && document.activeElement === document.querySelector('${more}')`));
  await f.click(more);
  await key('End', 'End', 35);
  assert.equal(await f.evaluate('document.activeElement?.textContent'), '删除项目');
  await key('Escape', 'Escape', 27);
  await f.poll(() => f.evaluate(`!document.querySelector('${menu}') && document.activeElement === document.querySelector('${more}')`));
  await f.rpc('Emulation.setDeviceMetricsOverride', { width: 1168, height: 768, deviceScaleFactor: 1.25, mobile: false });
  await f.rpc('Emulation.setEmulatedMedia', { features: [{ name: 'forced-colors', value: 'active' }, { name: 'prefers-reduced-motion', value: 'reduce' }] });
  try {
    await f.click(more);
    await f.poll(() => f.evaluate(`!!document.querySelector('${menu}')`));
    const accessibleMenu = await f.evaluate(`(() => {
      const panel = document.querySelector('${menu}');
      const rect = panel.getBoundingClientRect();
      const line = getComputedStyle(panel.querySelector('.danger-button'), '::before');
      return {
        fits: rect.left >= 8 && rect.right <= innerWidth - 8 && rect.top >= 32 && rect.bottom <= innerHeight - 8,
        animation: getComputedStyle(panel).animationName,
        divider: line.borderTopWidth
      };
    })()`);
    assert.deepEqual(accessibleMenu, { fits: true, animation: 'none', divider: '1px' });
    await key('Escape', 'Escape', 27);
  } finally {
    await f.rpc('Emulation.setEmulatedMedia', { features: [] });
    await f.rpc('Emulation.clearDeviceMetricsOverride', {});
  }
  await f.click('.project-card', '导航验收项目');
  await f.poll(() => f.evaluate('!!document.querySelector(".flow-wrap")'));
  await f.evaluate('document.querySelector(".flow-wrap").focus()');
  await key('F10', 'F10', 121, 8);
  await f.poll(() => f.evaluate('!!document.querySelector(".canvas-context-menu")'));
  assert(await f.evaluate('!document.querySelector(".canvas-context-menu kbd")'), 'the workflow menu opens without shortcut badges');
  await key('Escape', 'Escape', 27);
  await f.click('.project-view-nav button', 'Issue');
  const ownerFilter = 'select[aria-label="筛选 Issue 负责人"]';
  const owner = await f.evaluate(`(() => {
    const select = document.querySelector('${ownerFilter}');
    select.value = [...select.options].find(option => option.textContent === '未分配').value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return select.value;
  })()`);
  await f.fill('input[aria-label=搜索工作项]', '同名资料');
  await f.poll(() => f.evaluate('document.querySelector(".issue-table-scroll").getAttribute("aria-busy") === "false" && !!document.querySelector("[aria-label=清除关键词筛选]")'));
  await f.evaluate(`(() => {
    const select = document.querySelector('select[aria-label="筛选 Issue 状态"]');
    select.value = 'open';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  assert.deepEqual(await f.evaluate(`[...document.querySelectorAll('.issue-table tr[data-issue-row]')].map(row => ({
    id: row.dataset.issueRow, context: row.querySelector('.todo-context')?.textContent ?? '',
  }))`), [{ id: grandparent.id, context: '上级' }, { id: parent.id, context: '上级' }, { id: issue.id, context: '' }]);
  await f.click(`[data-issue-id="${issue.id}"]`);
  await f.poll(() => f.evaluate('document.querySelector("[aria-label=工作项标题]")?.value === "同名资料"'));
  await f.click('button[aria-label="清除状态筛选"]');
  assert(await f.evaluate(`document.querySelector('[data-issue-row="${issue.id}"]').classList.contains('is-selected') &&
    document.querySelector('${ownerFilter}').value === ${JSON.stringify(owner)} &&
    document.querySelector('input[aria-label=搜索工作项]').value === '同名资料'`), 'removing status keeps selected ID, owner and search');
  await f.screenshot('issue-filtered-ancestors.png');
  await f.click('button[aria-label="关闭 Issue 详情"]');
  await f.click('button[aria-label="清除 Issue 搜索"]');
  assert(await f.evaluate(`document.querySelector('${ownerFilter}').value === ${JSON.stringify(owner)} &&
    document.activeElement?.matches('input[aria-label=搜索工作项]') && document.activeElement.value === ''`), 'clearing Issue search retains the owner and restores focus');
  await f.click('button[aria-label=清除负责人筛选]');
  const normalWidth = await f.evaluate('innerWidth');
  await f.rpc('Emulation.setDeviceMetricsOverride', { width: 880, height: 720, deviceScaleFactor: 1.25, mobile: false });
  try {
    const issueRow = `[data-issue-row="${issue.id}"]`;
    await f.poll(() => f.evaluate(`!!document.querySelector('${issueRow}') && innerWidth === 880 && !!document.querySelector('.app-shell-compact')`));
    const positions = await f.evaluate(`(() => {
      const table = document.querySelector('.issue-table-scroll');
      const row = document.querySelector('${issueRow}');
      const left = row.cells[0].getBoundingClientRect().left;
      table.scrollLeft = table.scrollWidth;
      const bounds = table.getBoundingClientRect();
      const updated = row.lastElementChild.querySelector('time').getBoundingClientRect();
      const rowHeight = row.getBoundingClientRect().height;
      return { overflow: table.scrollLeft > 0, titleStays: Math.abs(left - row.cells[0].getBoundingClientRect().left) < 2,
        dateVisible: updated.right <= bounds.right && updated.left > row.cells[0].getBoundingClientRect().right,
        rowIsCompact: rowHeight >= 34 && rowHeight <= 40 };
    })()`);
    assert.deepEqual(positions, { overflow: true, titleStays: true, dateVisible: true, rowIsCompact: true });
    await f.screenshot('issue-table-scroll.png');
    await f.evaluate('document.querySelector(".issue-table-scroll").scrollLeft = 0');
  } finally { await f.rpc('Emulation.clearDeviceMetricsOverride'); }
  await f.poll(() => f.evaluate(`innerWidth === ${normalWidth}`));
  await f.click(`[data-issue-id="${issue.id}"]`);
  await f.poll(() => f.evaluate('document.querySelector("[aria-label=工作项标题]")?.value === "同名资料"'));
  await f.click('[aria-label="Issue 路径"] summary', '更多上级');
  assert(await f.evaluate('document.querySelector(\'[aria-label="Issue 路径"] details[open]\')?.textContent.includes("工作事项总览")'));
  await key('Escape', 'Escape', 27);
  await f.screenshot('issue-path.png');
  await f.fill('[aria-label=工作项标题]', '尚未保存的标题');
  await f.evaluate('window.confirm = () => false');
  await f.click('[aria-label="Issue 路径"] summary', '更多上级');
  await f.click('.item-path-parents button', '工作事项总览');
  assert(await f.evaluate(`document.activeElement.closest(".item-path details[open]")?.contains(document.activeElement) && document.activeElement.textContent === ${JSON.stringify(longTitle)}`));
  await key('Escape', 'Escape', 27);
  await f.click('.project-view-nav button', '文档');
  assert.equal(await f.evaluate('document.querySelector("[aria-label=工作项标题]").value'), '尚未保存的标题');
  assert.equal((await f.engine.command({ type: 'get_project_item', projectId: project.id, itemId: issue.id })).projectItem.item.title, '同名资料');
  await f.evaluate('window.confirm = () => true');
  const firstRead = f.hold(command => command.type === 'get_project_item' && command.itemId === doc.id, { before: true });
  await f.click('.project-view-nav button', '文档');
  const treeSize = '[aria-label="调整文件树宽度"]';
  await f.evaluate(`document.querySelector('${treeSize}').focus()`);
  await key('Home', 'Home', 36);
  await f.poll(() => f.evaluate(`(() => {
    const separator = document.querySelector('${treeSize}');
    return separator.getAttribute('aria-valuemin') === separator.getAttribute('aria-valuenow');
  })()`));
  const documentSearch = '.document-workspace input[aria-label=搜索工作项]';
  const query = '没有对应的文档标题';
  await f.evaluate(`document.querySelector('${documentSearch}').focus()`);
  await f.rpc('Input.imeSetComposition', { text: query, selectionStart: query.length, selectionEnd: query.length });
  await f.poll(() => f.evaluate(`document.querySelector('${documentSearch}').value === ${JSON.stringify(query)}`));
  assert(await f.evaluate('!document.querySelector(".document-workspace .management-empty")'), 'composing a query does not filter the document tree');
  const searchBounds = await f.evaluate(`(() => {
    const input = document.querySelector('${documentSearch}');
    const field = input.closest('[role=search]');
    const button = field.querySelector('button');
    const actions = document.querySelector('.document-workspace .management-actions');
    const frame = field.getBoundingClientRect();
    const actionBounds = actions.getBoundingClientRect();
    return { width: frame.width, editableWidth: input.getBoundingClientRect().width,
      clearInset: frame.right - button.getBoundingClientRect().right,
      actionGap: actionBounds.left - frame.right, rowOffset: Math.abs(actionBounds.top - frame.top),
      toolbarWrap: getComputedStyle(field.parentElement).flexWrap };
  })()`);
  assert(searchBounds.width >= 159 && searchBounds.editableWidth >= 60 && searchBounds.clearInset >= -1 &&
    searchBounds.actionGap >= 0 && searchBounds.rowOffset < 1 && searchBounds.toolbarWrap === 'nowrap', JSON.stringify(searchBounds));
  f.rejectCommitted(command => command.type === 'search_project_items' && command.query.kind === 'document' && command.query.text === query);
  await f.rpc('Input.insertText', { text: query });
  await f.poll(() => f.evaluate('document.querySelector(".document-search-feedback")?.textContent.includes("文档搜索失败")'));
  assert.match(await f.evaluate('document.querySelector(".document-search-feedback").textContent'), /已提交但确认丢失/);
  assert.equal(await f.evaluate('document.querySelector(".error-banner")?.textContent.includes("已提交但确认丢失") ?? false'), false);
  await f.click('.document-search-feedback button', '重试搜索');
  await f.poll(() => f.evaluate('document.querySelector(".document-workspace .management-empty")?.textContent.includes("没有匹配的")'));
  await f.click('button[aria-label=清除文档搜索]');
  await f.poll(() => f.evaluate('document.activeElement?.getAttribute("aria-label") === "搜索工作项" && document.activeElement.value === ""'));
  await f.click(`[data-document-key="file:${doc.id}"]`);
  await firstRead.arrived;
  assert(await f.evaluate('!!document.querySelector(".management-detail .reading-placeholder")'));
  f.rejectCommitted(command => command.type === 'get_project_item' && command.itemId === doc.id);
  firstRead.release();
  await f.click('.management-detail button[aria-label="重试读取文档"]');
  await f.poll(() => f.evaluate(`!!document.querySelector('[data-content-identity="project:${project.id}:${doc.id}"]')`));
  await f.click('[aria-label="文档路径"] button', '乙');
  await f.poll(() => f.evaluate('document.activeElement.dataset.documentPath === "docs/参考/甲/乙"'));
  assert.equal(await f.evaluate('!!document.querySelector(\'[aria-label="文档路径"] details\')'), false, 'short directories are visible when they fit');
  const documentRow = `[data-document-key="file:${doc.id}"]`;
  await f.evaluate(`document.querySelector('${documentRow}').focus()`);
  await key('F10', 'F10', 121, 8);
  await f.poll(() => f.evaluate('!!document.activeElement?.closest(\'[role=menu][aria-label=文档操作]\')'));
  assert.equal(await f.evaluate("getComputedStyle(document.activeElement, '::before').content"), 'none', 'a document menu with one action has no group divider');
  await key('Escape', 'Escape', 27);
  await f.poll(() => f.evaluate(`!document.querySelector('[role=menu][aria-label=文档操作]') && document.activeElement === document.querySelector('${documentRow}')`));
  const file = join(root, doc.path), temporary = join(root, 'read-test-held.bin');
  renameSync(file, temporary);
  try {
    await f.click(`[data-document-key="file:${doc.id}"]`);
    await f.poll(() => f.evaluate('document.querySelector(".management-detail [role=alert]")?.textContent.includes("文档文件缺失")'));
    assert(await f.evaluate('document.querySelector(".document-canvas")?.textContent.includes("导航验证正文")'));
  } finally { renameSync(temporary, file); }
  await f.click('.management-detail button[aria-label="重试读取文档"]');
  await f.poll(() => f.evaluate('!document.querySelector(".management-detail [role=alert]")'));
  const documentIdentity = await f.evaluate("document.querySelector('[data-content-identity]').dataset.contentIdentity");
  const sidebar = '#workspace-sidebar-content';
  const scroll = await f.evaluate(`(() => {
    const list = document.querySelector('${sidebar}'); list.style.maxHeight = '48px'; list.scrollTop = 20; return list.scrollTop;
  })()`);
  assert(scroll > 0);
  const toggle = drawerToggle;
  await f.click(toggle);
  await f.poll(() => f.evaluate('document.querySelector(".workspace-sidebar").getBoundingClientRect().width === 32'));
  await f.screenshot('project-list-collapsed.png');
  await f.click(toggle);
  await f.poll(() => f.evaluate('document.querySelector(".workspace-sidebar").getBoundingClientRect().width === 220'));
  assert.equal(await f.evaluate(`document.querySelector('${sidebar}').scrollTop`), scroll);
  assert.equal(await f.evaluate("document.querySelector('[data-content-identity]').dataset.contentIdentity"), documentIdentity);
  assert(await f.evaluate('document.querySelector("#sidebar-project-list [aria-current=page]").textContent.includes("导航验收项目")'));
  await f.screenshot('document-path.png');
});

test('project document titles align with the outline while the path remains navigable', async t => {
  const projectName = '文档标题对齐验收';
  const title = '跨部门发布与联调验收文档';
  const parents = ['项目资料与验收归档', '跨部门发布交接及验收记录', '联调验证与保存回归记录', '提交资料'];
  const parentPath = `docs/${parents[0]}`;
  const path = `docs/${parents.join('/')}/handoff.md`;
  const body = Array.from({ length: 36 }, (_, index) => `## 验收段落 ${index + 1}\n\n项目文档正文。`).join('\n\n');
  let documentId;
  const f = await openFeedFixture(t, {
    async prepare(engine, fixture) {
      const root = projectDirectory(fixture, 'document-layout');
      const { project } = (await engine.command({ type: 'create_project', root, name: projectName })).snapshot.selected;
      const { item } = (await engine.command({ type: 'update_project_item', projectId: project.id, input: {
        request_id: crypto.randomUUID(), operation: 'create', kind: 'document', title, path, body,
      } })).projectItem;
      documentId = item.id;
    },
  });
  const { click, evaluate, poll, rpc, screenshot } = f;
  const breadcrumb = 'nav[aria-label="文档路径"]';
  const rail = '[aria-label="调整大纲宽度"]';
  const treeRail = '[aria-label="调整文件树宽度"]';
  const thumb = '[role="scrollbar"][aria-label="滚动文档正文"]';
  const mode = label => click('.document-workspace .item-detail-heading button', label);
  const frame = () => evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  const key = async (name, windowsVirtualKeyCode) => {
    for (const type of ['keyDown', 'keyUp']) await rpc('Input.dispatchKeyEvent', {
      type, key: name, code: name, windowsVirtualKeyCode,
      ...(name === 'Enter' && type === 'keyDown' ? { text: '\r' } : {}),
    });
  };
  async function assertAligned(label, capture) {
    await frame();
    const geometry = await evaluate(`(() => {
      const pane = document.querySelector('.document-workspace .management-detail');
      const toolbar = pane.querySelector('.item-detail-heading');
      const outline = document.querySelector('[aria-label="大纲与引用"]');
      const path = document.querySelector('${breadcrumb}');
      const current = path.querySelector('[aria-current="page"]');
      return {
        viewport: innerWidth, detailWidth: pane.clientWidth, toolbarBottom: toolbar.getBoundingClientRect().bottom,
        outlineTop: outline.getBoundingClientRect().top,
        railTop: document.querySelector('${rail}').getBoundingClientRect().top,
        outlineTitle: outline.querySelector('h2').getBoundingClientRect().top,
        contentTitle: pane.querySelector('.document-title').getBoundingClientRect().top,
        pathBottom: path.getBoundingClientRect().bottom, pathHeight: path.getBoundingClientRect().height,
        currentWidth: current.getBoundingClientRect().width,
        currentTitle: current.title,
      };
    })()`);
    if (capture) await screenshot(capture);
    t.diagnostic(`${label}: ${JSON.stringify(geometry)}`);
    assert(Math.abs(geometry.outlineTitle - geometry.contentTitle) <= 1, `${label}: both titles start on the same row`);
    assert(Math.abs(geometry.outlineTop - geometry.toolbarBottom) <= 1 && Math.abs(geometry.railTop - geometry.toolbarBottom) <= 1,
      `${label}: outline and rail start at the toolbar edge`);
    assert(geometry.pathBottom <= geometry.toolbarBottom && geometry.pathHeight <= 25 && geometry.contentTitle > geometry.toolbarBottom,
      `${label}: path stays on one line inside the toolbar and the document title starts below it`);
    assert(geometry.currentWidth > 0 && geometry.currentTitle === title, `${label}: current path item is visible and has its full title`);
  }
  const scroll = () => evaluate(`(() => {
    const pane = document.querySelector('.document-workspace .management-detail');
    const thumb = document.querySelector('${thumb}');
    return {
      body: pane.scrollTop, thumb: thumb ? Number(thumb.getAttribute('aria-valuenow')) : null,
      outline: document.querySelector('.document-sidebar')?.scrollTop,
      tree: document.querySelector('.document-workspace .management-list').scrollTop,
    };
  })()`);
  async function returnToTop() {
    await click(thumb);
    await key('Home', 36);
    await poll(async () => { const current = await scroll(); return current.body === 0 && current.thumb === 0; });
  }

  await click('.icon-rail [aria-label="项目"]');
  await click('.project-card', projectName);
  await click('.project-view-nav button', '文档');
  await click(`[data-document-key="file:${documentId}"]`);
  await poll(() => evaluate('!!document.querySelector(".document-reading .document-title")'));
  await assertAligned('wide reading', 'document-alignment-wide-reading.png');
  await mode('编辑');
  await poll(() => evaluate('!!document.querySelector(".document-editing .document-title")'));
  await assertAligned('wide editing', 'document-alignment-wide-editing.png');
  await mode('阅读');

  await rpc('Emulation.setDeviceMetricsOverride', { width: 1100, height: 760, deviceScaleFactor: 1, mobile: false });
  await poll(() => evaluate(`innerWidth === 1100 && !!document.querySelector('.app-shell-compact .document-reading .document-title')
    && document.querySelector('${rail}')?.getAttribute('aria-valuemax') === '360'`));
  const atEnd = selector => evaluate(`(() => {
    const handle = document.querySelector(${JSON.stringify(selector)});
    return handle.getAttribute('aria-valuenow') === handle.getAttribute('aria-valuemax');
  })()`);
  await evaluate(`document.querySelector('${rail}').focus({ preventScroll: true })`);
  await key('End', 35);
  await poll(() => atEnd(rail));
  assert(await evaluate(`Number(document.querySelector('${rail}').getAttribute('aria-valuenow')) >= 300`));
  // Wait for the file tree to publish the space left by the expanded outline.
  await poll(() => evaluate(`(() => {
    const tree = document.querySelector('${treeRail}');
    const bodyWidth = document.querySelector('.document-workspace .management-detail').clientWidth;
    const treeWidth = Number(tree.getAttribute('aria-valuenow'));
    return Number(tree.getAttribute('aria-valuemax')) === Math.min(460, treeWidth + bodyWidth - 280);
  })()`));
  await evaluate(`document.querySelector('${treeRail}').focus({ preventScroll: true })`);
  await key('End', 35);
  await poll(() => atEnd(treeRail));
  const detailWidth = await evaluate("document.querySelector('.document-workspace .management-detail').clientWidth");
  assert(detailWidth >= 280 && detailWidth <= 300, `document width with both splitters at the end: ${detailWidth}px`);
  await returnToTop();
  await assertAligned('narrow reading', 'document-alignment-narrow-reading.png');
  await mode('编辑');
  await poll(() => evaluate('!!document.querySelector(".document-editing .document-title")'));
  await assertAligned('narrow editing', 'document-alignment-narrow-editing.png');
  await mode('阅读');

  await poll(() => evaluate(`!!document.querySelector('${breadcrumb} summary')`));
  await evaluate(`document.querySelector('${breadcrumb} button').focus({ preventScroll: true })`);
  await key('Tab', 9);
  assert(await evaluate(`document.activeElement.matches('${breadcrumb} summary')`));
  await key('Enter', 13);
  await poll(() => evaluate(`!!document.querySelector('${breadcrumb} details[open]')`));
  await evaluate(`Promise.all(document.querySelector('${breadcrumb} .item-path-parents').getAnimations().map(animation => animation.finished))`);
  await screenshot('document-alignment-narrow-parents.png');
  assert(await evaluate(`(() => {
    const menu = document.querySelector('${breadcrumb} details[open] button').parentElement;
    const bounds = menu.getBoundingClientRect();
    const pane = menu.closest('.management-detail').getBoundingClientRect();
    return bounds.width > 0 && bounds.left >= pane.left && bounds.right <= pane.right;
  })()`), 'folded parents menu fits the narrow pane');
  await key('Escape', 27);
  assert(await evaluate(`document.activeElement.matches('${breadcrumb} summary') && !document.querySelector('${breadcrumb} details[open]')`));
  await key('Enter', 13);
  await key('Tab', 9);
  assert.equal(await evaluate('document.activeElement.title'), parents[0]);
  await key('Enter', 13);
  await poll(() => evaluate(`document.activeElement.dataset.documentPath === ${JSON.stringify(parentPath)}`));
  assert.equal(await evaluate(`document.querySelector('${breadcrumb} [aria-current="page"]').title`), title);

  const initial = await scroll();
  const wheel = await evaluate(`(() => { const bounds = document.querySelector('${thumb}').getBoundingClientRect(); return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 }; })()`);
  await rpc('Input.dispatchMouseEvent', { type: 'mouseWheel', ...wheel, deltaX: 0, deltaY: 160 });
  const scrolled = await poll(async () => { const current = await scroll(); return current.body > 0 && Math.abs(current.body - current.thumb) <= 1 && current; });
  assert.equal(scrolled.outline, initial.outline);
  assert.equal(scrolled.tree, initial.tree);
  await mode('收起大纲');
  assert.equal((await scroll()).thumb, null);
  await mode('展开大纲');
  await poll(async () => { const current = await scroll(); return current.thumb !== null && Math.abs(current.body - current.thumb) <= 1; });
  await returnToTop();
  await assertAligned('narrow after outline restoration and return to top');
  await click('[aria-label="文档大纲"] button', '验收段落 18');
  await poll(() => evaluate("document.activeElement.textContent === '验收段落 18'"));
  const jump = await evaluate(`({ headingTop: document.activeElement.getBoundingClientRect().top,
    toolbarBottom: document.querySelector('.document-workspace .item-detail-heading').getBoundingClientRect().bottom })`);
  assert(jump.headingTop >= jump.toolbarBottom, `jumping to a heading leaves it visible below the sticky toolbar: ${JSON.stringify(jump)}`);
  t.diagnostic(`narrow outline jump: ${JSON.stringify(jump)}`);
  await screenshot('document-alignment-narrow-jump.png');

  await click('.document-file-operations summary', '文件操作');
  assert.equal(await evaluate('document.querySelector(\'input[aria-label="文档路径"]\').value'), path);
  t.diagnostic(`Screenshots: ${f.fixture}`);
});

test('settings separates appearance and account at desktop and scaled viewport sizes', async t => {
  const f = await openFeedFixture(t);
  await f.rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await f.click('.icon-rail button[aria-label=设置]');
  const nav = '[aria-label="设置分区"]';
  const layout = () => f.evaluate(`(() => {
    const navigation=document.querySelector('${nav}'), section=document.querySelector('.settings-layout > section:not([hidden])');
    return { navWidth:navigation.getBoundingClientRect().width, navHeight:[...navigation.querySelectorAll('button')].map(button=>button.getBoundingClientRect().height),
      width:section.getBoundingClientRect().width, title:getComputedStyle(section.querySelector('h2')).fontSize,
      motion:getComputedStyle(section).animationDuration, direction:getComputedStyle(navigation).flexDirection,
      sideRule:getComputedStyle(navigation).borderInlineEndWidth, bottomRule:getComputedStyle(navigation).borderBlockEndWidth,
      overflows:document.querySelector('.settings-page').scrollWidth>document.querySelector('.settings-page').clientWidth };
  })()`);
  await f.poll(() => f.evaluate(`!!document.querySelector('${nav} button[aria-current=page]')`));
  assert.equal(await f.evaluate(`document.querySelector('${nav} button[aria-current=page]').textContent`), '外观');
  assert.deepEqual(await layout(), { navWidth: 160, navHeight: [32, 32], width: 650, title: '18px', motion: '0.14s',
    direction: 'column', sideRule: '1px', bottomRule: '0px', overflows: false });
  await f.click(`${nav} button`, 'Codex 账号');
  assert(await f.evaluate('!document.querySelector(".account-settings").hidden && document.querySelector(".appearance-settings").hidden'));
  assert.equal((await layout()).title, '18px');
  assert.equal((await layout()).motion, '0.14s');
  await f.screenshot('settings-account.png');
  await f.rpc('Emulation.setDeviceMetricsOverride', { width: 1100, height: 720, deviceScaleFactor: 1, mobile: false });
  await f.poll(() => f.evaluate(`innerWidth===1100 && getComputedStyle(document.querySelector('${nav}')).flexDirection==="row"`));
  await f.rpc('Emulation.setDeviceMetricsOverride', { width: 880, height: 576, deviceScaleFactor: 1.25, mobile: false });
  await f.poll(() => f.evaluate('innerWidth===880'));
  await f.click(`${nav} button`, '外观');
  await f.poll(() => f.evaluate(`(() => { const nav = document.querySelector('${nav}').getBoundingClientRect(); const panel = document.querySelector('.appearance-settings').getBoundingClientRect(); return panel.height > 0 && nav.bottom <= panel.top && panel.right <= innerWidth; })()`));
  assert.deepEqual(await layout(), { navWidth: 650, navHeight: [32, 32], width: 650, title: '18px', motion: '0.14s',
    direction: 'row', sideRule: '0px', bottomRule: '1px', overflows: false });
  await f.screenshot('settings-compact.png');
  await f.rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await f.click(`${nav} button`, 'Codex 账号');
  assert.equal((await layout()).motion, '0s');
  await f.pressKey('Escape', 'Escape', 27);
  assert(await f.evaluate('!document.querySelector(".account-settings").hidden'));
});

test('notes sidebar uses the same heading and plus while preserving root creation and saved content', async t => {
  const f=await openFeedFixture(t),add='.workspace-sidebar [aria-label="新建笔记"]';
  await f.click('.icon-rail [aria-label=笔记]');
  await f.poll(()=>f.evaluate('!!document.querySelector(".icon-rail [aria-label=笔记][aria-current=page]")'));
  assert.equal(await f.evaluate('document.querySelector(".workspace-sidebar h2")?.textContent'),'笔记');
  await f.poll(()=>f.evaluate(`!!document.querySelector('${add}')&&!document.querySelector('${add}').disabled`));
  const button=await f.evaluate(`(()=>{const b=document.querySelector('${add}'),r=b.getBoundingClientRect();return {width:r.width,height:r.height,icon:!!b.querySelector('svg'),text:b.textContent}})()`);
  assert.deepEqual(button,{width:28,height:28,icon:true,text:''});
  await f.click(add);
  await f.poll(()=>f.evaluate('document.querySelector("[aria-label=笔记正文]")?.getAttribute("contenteditable")==="true"'));
  await f.fill('[aria-label=笔记标题]','侧栏笔记甲');
  await f.evaluate('document.querySelector("[aria-label=笔记正文]").focus({preventScroll:true})');
  await f.rpc('Input.insertText',{text:'第一份笔记的原正文'});
  const first=await f.poll(async()=>(await f.engine.command({type:'get_notes'})).notes.notes.find(n=>n.title==='侧栏笔记甲'&&n.body==='第一份笔记的原正文'));
  assert.equal(first.parentId,null);
  await f.rpc('Emulation.setDeviceMetricsOverride', { width: 1100, height: 720, deviceScaleFactor: 1, mobile: false });
  await f.poll(() => f.evaluate('!!document.querySelector(".app-shell-compact")'));
  await f.click(drawerToggle);
  for (const type of ['keyDown','keyUp']) await f.rpc('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await f.poll(() => f.evaluate(`document.activeElement === document.querySelector('${drawerToggle}') && document.activeElement.getAttribute('aria-expanded') === 'false' && !!document.querySelector('[aria-label=笔记正文]')`));
  await f.rpc('Emulation.clearDeviceMetricsOverride');
  await f.poll(() => f.evaluate('!document.querySelector(".app-shell-compact")'));
  await f.poll(()=>f.evaluate(`!document.querySelector('${add}').disabled`));
  await f.evaluate(`document.querySelector('${add}').focus()`);
  for(const type of ['keyDown','keyUp'])await f.rpc('Input.dispatchKeyEvent',{type,key:'Enter',code:'Enter',windowsVirtualKeyCode:13,...(type==='keyDown'?{text:'\r'}:{})});
  await f.poll(async()=>(await f.engine.command({type:'get_notes'})).notes.notes.length===2);
  const notes=(await f.engine.command({type:'get_notes'})).notes.notes;
  assert(notes.every(n=>n.parentId===null));assert.equal(notes.find(n=>n.id===first.id).body,'第一份笔记的原正文');
  await f.click('.sidebar-note-list button','侧栏笔记甲');
  await f.poll(()=>f.evaluate(`!!document.querySelector('.note-topic[data-note-id="${first.id}"]')`));
  await f.screenshot('notes-sidebar-heading.png');
});

test('feed sidebar plus opens the creation form from empty and detail views without discarding current input', async t => {
  const f=await openFeedFixture(t),add='.workspace-sidebar [aria-label="新建信息流"]';
  assert(await f.evaluate(`!!document.querySelector('${add}')`),'the feed sidebar needs an add button');
  assert.equal(await f.evaluate('document.querySelector(".sidebar-feed-list>header h2")?.textContent'),'信息流');
  await f.click(add);
  await f.poll(()=>f.evaluate('!!document.querySelector("[aria-label=采集需求]")&&!document.querySelector("[aria-label=采集需求]").readOnly'));
  assert.equal((await f.engine.command({type:'feed_snapshot'})).feed.snapshot.collections.length,0);
  await f.fill('[aria-label=采集名称]','侧栏新信息流');await f.fill('[aria-label=采集需求]','新增目标草稿');
  assert(await f.evaluate(`!!document.querySelector('${drawerToggle}')`), 'the shared drawer can collapse in the Feed workspace');
  await f.click(drawerToggle);
  await f.poll(() => f.evaluate(`document.querySelector('${drawerToggle}').getAttribute('aria-expanded') === 'false' && document.querySelector('.workspace-sidebar').getBoundingClientRect().width === 32`));
  assert(await f.evaluate(`(() => {
    const toggle = document.querySelector('${drawerToggle}');
    document.querySelector('${add}').focus();
    return document.activeElement === toggle && document.querySelector('[aria-label=采集需求]').value === '新增目标草稿';
  })()`));
  await f.click('.feed-new>button','返回信息流');
  await f.poll(() => f.evaluate('document.activeElement === document.querySelector(".feed-workspace > .page-heading button")'));
  await f.click(drawerToggle);
  await f.poll(() => f.evaluate(`document.querySelector('${drawerToggle}').getAttribute('aria-expanded') === 'true' && document.querySelector('.workspace-sidebar').getBoundingClientRect().width === 220`));
  await f.click(add);
  assert.equal(await f.evaluate('document.querySelector("[aria-label=采集需求]").value'), '新增目标草稿');
  await f.click('.feed-new>button','返回信息流');
  await f.poll(()=>f.evaluate(`document.activeElement===document.querySelector('${add}')`));
  const old=await createCollection(f,'已有信息流');await openCollection(f,'已有信息流');
  await f.click(add);
  await f.poll(()=>f.evaluate('document.querySelector("[aria-label=采集需求]")?.value==="新增目标草稿"'));
  assert.equal(await f.evaluate('document.querySelector("[aria-label=采集名称]").value'),'侧栏新信息流');
  await f.click('.feed-new .feed-send');
  await f.poll(()=>f.evaluate('document.querySelector(".feed-collection>header h2")?.textContent==="侧栏新信息流"'));
  await f.poll(()=>f.evaluate('document.querySelectorAll(".sidebar-feed-item").length===2'));
  assert.equal((await f.engine.command({type:'get_feed_collection',collectionId:old.collectionId})).feed.collection.collection.name,'已有信息流');
  await f.evaluate(`document.querySelector('${add}').focus()`);
  for(const type of ['keyDown','keyUp'])await f.rpc('Input.dispatchKeyEvent',{type,key:'Enter',code:'Enter',windowsVirtualKeyCode:13,...(type==='keyDown'?{text:'\r'}:{})});
  await f.poll(()=>f.evaluate('!!document.querySelector(".feed-new")'));
  assert.equal((await f.engine.command({type:'feed_snapshot'})).feed.snapshot.collections.length,2);
  const bounds = await f.evaluate(`(() => {
    const drawer = document.querySelector('.workspace-sidebar').getBoundingClientRect();
    const create = document.querySelector('${add}').getBoundingClientRect();
    const toggle = document.querySelector('${drawerToggle}').getBoundingClientRect();
    return {
      visible: create.left >= drawer.left && create.right <= drawer.right && create.top >= drawer.top && create.bottom <= drawer.bottom,
      sameRow: Math.abs((create.top + create.height / 2) - (toggle.top + toggle.height / 2)) < 1,
      separate: create.right <= toggle.left, width: create.width, height: create.height,
    };
  })()`);
  assert.deepEqual(bounds, { visible: true, sameRow: true, separate: true, width: 28, height: 28 });
  await f.screenshot('feed-sidebar-add.png');
  const snapshot=(await f.engine.command({type:'feed_snapshot'})).feed.snapshot;
  f.emitFeed({...snapshot,storageError:'fixture storage unavailable'});
  await f.poll(()=>f.evaluate(`document.querySelector('${add}').disabled`));
});

test('rail navigation exposes module lists and independent persistent note canvases', async t => {
  const f = await openFeedFixture(t);
  for (const name of ['项目', '信息流', '笔记', '画布', '知识库']) {
    assert.equal(await f.evaluate(`!!document.querySelector('.icon-rail button[aria-label="${name}"]')`), true, `${name} belongs in the rail`);
  }
  assert.equal(await f.evaluate('document.querySelectorAll(".icon-rail>span").length'), 0);
  await f.click(drawerToggle);
  await f.poll(() => f.evaluate('document.querySelector(".workspace-sidebar").getBoundingClientRect().width === 32'));
  for (const label of ['项目', '信息流', '笔记', '画布', '知识库', '设置']) {
    await f.click(`.icon-rail button[aria-label="${label}"]`);
    await f.poll(() => f.evaluate(`document.querySelector('.icon-rail button[aria-current=page]')?.getAttribute('aria-label')===${JSON.stringify(label)}`));
    const headed=['信息流','笔记','画布'].includes(label);
    if(headed)await f.poll(()=>f.evaluate(`document.querySelector('.workspace-sidebar h2')?.textContent===${JSON.stringify(label)}`));
    const sidebar = await f.evaluate('(()=>{const s=document.querySelector(".workspace-sidebar"),n=s.querySelector("nav"),r=s.getBoundingClientRect();return {brands:s.querySelectorAll(".brand").length,headings:s.querySelectorAll("h2,.sidebar-heading").length,gap:n.getBoundingClientRect().top-r.top-parseFloat(getComputedStyle(s).paddingTop)}})()');
    assert.equal(sidebar.brands, 0); assert.equal(sidebar.headings, headed ? 1 : 0);
    if (label === '设置') {
      assert.equal(await f.evaluate('getComputedStyle(document.querySelector(".workspace-sidebar")).display'), 'none');
      assert.equal(await f.evaluate(`!!document.querySelector('${drawerToggle}')`), false);
    } else {
      assert(Math.abs(sidebar.gap - (['项目', '知识库'].includes(label) ? 36 : 0)) <= 1);
      assert(await f.evaluate(`document.querySelector('${drawerToggle}').getAttribute('aria-expanded') === 'false' && document.querySelector('#workspace-sidebar-content').inert`), label);
    }
    const colors = await f.evaluate(`(() => {
      const background = selector => getComputedStyle(document.querySelector(selector)).backgroundColor;
      const sample = document.createElement('span'); document.body.append(sample);
      const token = name => { sample.style.color = 'var(--theme-' + name + ')'; return getComputedStyle(sample).color; };
      const palette = { sidebar: token('sidebar'), surface: token('surface') };
      sample.remove();
      return { palette, sidebar: background('.workspace-sidebar'), surface: background('.app-content'), rail: background('.icon-rail'), frame: background('.window-titlebar') };
    })()`);
    assert.equal(colors.surface, colors.palette.surface);
    assert.equal(colors.rail, colors.frame);
    if (label !== '设置') { assert.equal(colors.sidebar, colors.palette.sidebar); assert.notEqual(colors.sidebar, colors.rail); }
    if (label === '笔记') assert.equal(await f.evaluate('document.querySelector(".workspace-sidebar nav")?.firstElementChild?.textContent'), '笔记');
  }
  await f.rpc('Emulation.setDeviceMetricsOverride', { width: 1150, height: 720, deviceScaleFactor: 1, mobile: false });
  await f.rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await f.click('.icon-rail button', '项目');
  await f.poll(() => f.evaluate(`document.querySelector('${drawerToggle}').getAttribute('aria-expanded') === 'false'`));
  assert.equal(await f.evaluate('getComputedStyle(document.querySelector(".app-shell")).transitionDuration'), '0s');
  assert.equal(await f.evaluate(`getComputedStyle(document.querySelector('${drawerToggle}')).transitionDuration`), '0s');
  await f.click(drawerToggle);
  await f.poll(() => f.evaluate('document.querySelector(".workspace-sidebar").getBoundingClientRect().width === 180'));
  await f.rpc('Emulation.clearDeviceMetricsOverride');
  await f.rpc('Emulation.setEmulatedMedia', { features: [] });
  assert.equal(await f.evaluate('!!document.querySelector(".workspace-sidebar [aria-label=项目列表]")'), true);
  await createCollection(f, '左侧采集甲'); await createCollection(f, '左侧采集乙');
  await f.click('.icon-rail button', '信息流');
  await f.poll(() => f.evaluate('document.querySelectorAll(".workspace-sidebar .sidebar-feed-item").length===2'));
  await f.click('.workspace-sidebar .sidebar-feed-item', '左侧采集乙');
  await f.poll(() => f.evaluate('document.querySelector(".feed-collection h2")?.textContent==="左侧采集乙"'));
  await f.click('.workspace-sidebar .sidebar-feed-item', '左侧采集甲');
  await f.poll(() => f.evaluate('document.querySelector(".feed-collection h2")?.textContent==="左侧采集甲"'));
  await f.click('.workspace-sidebar .sidebar-feed-item', '左侧采集甲');
  assert.equal(await f.evaluate('document.querySelector(".feed-collection h2")?.textContent'), '左侧采集甲');

  const create = async (title, parentId = null, body = '') => {
    const book = (await f.engine.command({ type: 'get_notes' })).notes;
    return (await f.engine.command({ type: 'update_note', input: { operation: 'create', title, body, parentId, expected_revision: book.revision, request_id: crypto.randomUUID() } })).noteId;
  };
  const b = await create('画布乙'), bChild = await create('乙的子笔记', b);
  const a = await create('画布甲', null, `[另一画布](mixcat-note://${bChild})`), aChild = await create('甲的子笔记', a);
  await f.click('.icon-rail button', '笔记');
  await f.click('.sidebar-note-list button', '画布甲');
  const ids = () => f.evaluate('[...document.querySelectorAll(".note-topic")].map(node=>node.dataset.noteId).sort()');
  await f.poll(async () => JSON.stringify(await ids()) === JSON.stringify([a, aChild].sort()));
  await f.poll(() => f.evaluate(`!!localStorage.getItem('mixcat.notes.canvas.v1:${a}')`));
  const bounds = await f.evaluate('(()=>{const r=document.querySelector(".notes-map-pane").getBoundingClientRect();return {x:r.left+40,y:r.top+200}})()');
  const before = await f.evaluate('document.querySelector(".notes-workspace .react-flow__viewport").style.transform');
  await f.rpc('Input.dispatchMouseEvent', { type: 'mouseWheel', ...bounds, deltaX: 0, deltaY: -150 });
  await f.poll(() => f.evaluate(`document.querySelector('.notes-workspace .react-flow__viewport').style.transform!==${JSON.stringify(before)}`));
  await f.poll(() => f.evaluate(`!!JSON.parse(localStorage.getItem('mixcat.notes.canvas.v1:${a}')).viewport`));
  // Wait for React Flow's wheel gesture to finish before switching canvases.
  await new Promise(done => setTimeout(done, 300));
  const viewA = await f.evaluate('document.querySelector(".notes-workspace .react-flow__viewport").style.transform');
  await f.click('.sidebar-note-list button', '画布乙');
  await f.poll(async () => JSON.stringify(await ids()) === JSON.stringify([b, bChild].sort()));
  await f.click('.sidebar-note-list button', '画布甲');
  await f.poll(() => f.evaluate(`document.querySelector('.notes-workspace .react-flow__viewport').style.transform===${JSON.stringify(viewA)}`));
  await f.screenshot('independent-note-canvas.png');
  await reloadFeed(f); await f.click('.icon-rail button', '笔记');
  await f.poll(async () => JSON.stringify(await ids()) === JSON.stringify([a, aChild].sort()));
  await f.poll(() => f.evaluate(`document.querySelector('.notes-workspace .react-flow__viewport').style.transform===${JSON.stringify(viewA)}`));

  const point = await f.evaluate(`(()=>{const r=document.querySelector('.note-topic[data-note-id="${a}"]').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
  for (const type of ['mousePressed', 'mouseReleased']) await f.rpc('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 2 });
  await f.click('.notes-document-pane .item-reference', '另一画布');
  await f.poll(async () => JSON.stringify(await ids()) === JSON.stringify([b, bChild].sort()));
  await f.poll(() => f.evaluate(`!!document.querySelector('[data-content-identity="note:${bChild}"]')`));
  await f.click('.notes-document-toolbar button', '脑图');
  await f.click(`.note-topic[data-note-id="${b}"] .note-topic-fold:not(:disabled)`);
  await f.poll(async () => (await ids()).length === 1);
  await f.click('.sidebar-note-list button', '画布甲');
  await f.fill('[aria-label=搜索笔记]', '乙的子笔记');
  await f.click('.notes-search-results button', '乙的子笔记');
  await f.poll(async () => JSON.stringify(await ids()) === JSON.stringify([b, bChild].sort()));
  await f.poll(() => f.evaluate(`!!document.querySelector('[data-content-identity="note:${bChild}"]')`));
  await f.click('.workspace-sidebar [aria-label="新建笔记"]');
  await f.fill('[aria-label=笔记标题]', '侧栏新笔记');
  await f.poll(async () => (await f.engine.command({ type: 'get_notes' })).notes.notes.some(note => note.title === '侧栏新笔记' && note.parentId === null));
  await f.poll(async () => (await ids()).length === 1);
  await f.click('.icon-rail button', '知识库');
  assert.match(await f.evaluate('document.querySelector(".pending-page").textContent'), /待设计/);
  await f.screenshot('knowledge-pending.png');
});
