import assert from 'node:assert/strict';
import test from 'node:test';
import { openFeedFixture } from './feed-electron-fixture.mjs';
import { projectDirectory } from '../src/core/paths.ts';

test('069 keeps a failed save actionable at the bottom of a long document', async t => {
  const projectName = '文档保存反馈验收';
  const title = '发布交接记录与验收说明：复核事项、当前进度与负责人交接明细';
  const reason = '该文件正在被其他程序使用，当前修改未写入。请关闭正在编辑文件的程序再重试。请核对文件 发布交接记录与验收说明.md。';
  const body = Array.from({ length: 60 }, (_, i) => `第 ${i + 1} 段交接说明，记录文档交付、检查时间及当前负责人。`).join('\n\n');
  const extra = '\n\n补充一个需要核对的交接事项。';
  const writes = [];
  let projectId, documentId;
  const edit = command => command?.type === 'update_project_item' && command.input.operation === 'edit' && command.input.id === documentId;
  const app = await openFeedFixture(t, {
    onCommand(command) { if (edit(command)) writes.push(command.input.body); },
    async prepare(engine, fixture) {
      const project = (await engine.command({ type: 'create_project', name: projectName,
        root: projectDirectory(fixture, 'long-document') })).snapshot.selected.project;
      projectId = project.id;
      const created = await engine.command({ type: 'update_project_item', projectId,
        input: { operation: 'create', kind: 'document', title, body, request_id: crypto.randomUUID() } });
      documentId = created.projectItem.item.id;
    },
  });
  const { click, evaluate, poll, rpc, screenshot } = app;
  await rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
  await click('.icon-rail button[aria-label="项目"]');
  await click('#sidebar-project-list button,.project-card', projectName);
  await click('.project-view-nav button', '文档');
  await rpc('Emulation.setDeviceMetricsOverride', { width: 880, height: 576, deviceScaleFactor: 1.25, mobile: false });
  await evaluate("document.documentElement.dataset.theme = 'dark'");
  await click(`[data-document-key="file:${documentId}"]`);
  await click('.item-detail-heading button', '编辑');
  await poll(() => evaluate("!!document.querySelector('.document-editing .cm-content')"));
  await evaluate("document.querySelector('.document-editing .cm-content').focus()");
  for (const type of ['keyDown', 'keyUp']) await rpc('Input.dispatchKeyEvent', { type, key: 'End', code: 'End', windowsVirtualKeyCode: 35, modifiers: 2 });
  await poll(() => evaluate("document.querySelector('.document-workspace .management-detail').scrollTop > 700"));
  await evaluate("void (window.documentEditorBeforeSave = document.querySelector('.document-editing .cm-content'))");
  app.rejectNext(edit, reason);
  await rpc('Input.insertText', { text: extra });
  await poll(() => evaluate(`document.querySelector('.document-save-notice [role="alert"]')?.textContent.includes(${JSON.stringify(reason)})`));
  const getDocument = async () => (await app.engine.command({ type: 'get_project_item', projectId, itemId: documentId })).projectItem.item;
  assert.equal((await getDocument()).body, body);
  assert.deepEqual(writes, [body + extra], 'the failed save attempted the complete input once');
  assert(await evaluate("document.activeElement === window.documentEditorBeforeSave"), 'the failed save preserves the editing control and focus');
  const readout = await evaluate(`(() => {
    const notice = document.querySelector('.document-save-notice'), detail = notice.querySelector('[role=alert]');
    const title = notice.querySelector('.important-notice-label strong');
    const retry = [...notice.querySelectorAll('button')].find(button => button.textContent === '重试保存');
    const locate = notice.querySelector('.important-notice-location');
    const panel = document.querySelector('.document-workspace .management-detail');
    const p = panel.getBoundingClientRect(), rect = retry.getBoundingClientRect(), d = detail.getBoundingClientRect();
    const toolbar = notice.closest('.item-detail-heading').getBoundingClientRect();
    const css = getComputedStyle(detail), icon = notice.querySelector('.important-notice-icon').getBoundingClientRect();
    return { position: panel.scrollTop, notice: notice.getBoundingClientRect().toJSON(), panel: p.toJSON(), toolbarTop: toolbar.top,
      retry: retry.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)),
      reason: detail.contains(document.elementFromPoint(d.x + 8, d.y + 8)),
      alignedActions: Math.abs(locate.getBoundingClientRect().y + locate.getBoundingClientRect().height / 2 - (rect.y + rect.height / 2)) <= 1,
      icon: [icon.width,icon.height], text: [css.fontSize,css.lineHeight], animation: getComputedStyle(notice).animationDuration,
      gaps: [getComputedStyle(notice).rowGap, getComputedStyle(notice).columnGap],
      title: title.textContent, titleBox: [title.clientWidth, title.scrollWidth, title.clientHeight, title.scrollHeight],
      scrollableReason: detail.scrollHeight > detail.clientHeight && detail.clientHeight <= 66,
      reasonPoint: { x: d.x + 12, y: d.y + d.height / 2 } };
  })()`);
  t.diagnostic(JSON.stringify(readout));
  await evaluate("Promise.all(document.querySelector('.document-save-notice').getAnimations().map(animation => animation.finished.catch(() => {})))");
  await screenshot('069-long-document-save-notice.png');
  assert(readout.position > 700 && readout.retry && readout.reason, 'the visible status and Retry button stay within the reading viewport');
  assert(Math.abs(readout.toolbarTop - readout.panel.top) <= 1, 'the pinned toolbar reaches the top edge of the reading viewport');
  assert(readout.alignedActions, 'both narrow notification actions fit on one row');
  assert.deepEqual(readout.icon, [24, 24]);
  assert.deepEqual(readout.text, ['14px', '22px']);
  assert.equal(readout.animation, '0.16s');
  assert.equal(readout.title, title);
  const [titleWidth, titleScrollWidth, titleHeight, titleScrollHeight] = readout.titleBox;
  assert(titleHeight > 22 && titleScrollHeight === titleHeight && titleScrollWidth === titleWidth,
    'the complete document title wraps without clipping in the narrow notification');
  assert.deepEqual(readout.gaps, ['6px', '10px']);
  assert(readout.scrollableReason, 'a long failure reason can scroll within the bounded notification');
  await rpc('Input.dispatchMouseEvent', { type: 'mouseWheel', ...readout.reasonPoint, deltaX: 0, deltaY: 200 });
  await poll(() => evaluate("document.querySelector('.document-save-notice [role=alert]').scrollTop > 0"));
  assert.equal(await evaluate("document.querySelector('.document-workspace .management-detail').scrollTop"), readout.position,
    'reading the failure reason leaves the document scroll position alone');
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.document-save-notice')).animationName"), 'none');
  await click('.document-save-notice button', '重试保存');
  await poll(async () => (await getDocument()).body === body + extra);
  assert.deepEqual(writes, [body + extra, body + extra]);
  await poll(() => evaluate("!document.querySelector('.document-save-notice')"));
  assert(await evaluate("document.querySelector('.document-workspace .management-detail').scrollTop > 700"));
});
