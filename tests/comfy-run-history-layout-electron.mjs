import assert from 'node:assert/strict';
import test from 'node:test';
import { projectDirectory } from '../src/core/paths.ts';
import { openFeedFixture } from './feed-electron-fixture.mjs';
import { editorText } from './human-review-electron-fixture.mjs';

test('130 shows native Comfy run identity and keeps output actions scoped to their run', async t => {
  const finalRun = {
    id: 'run-complete-2026-12-02-001', promptId: 'native-prompt-6587', requestId: 'request-complete',
    status: 'succeeded', waiting: true, assets: [
      { id: 'poster', relativePath: '成果/十二月视觉素材/成品海报横版最终确认.png', mime: 'image/png', bytes: 124801 },
      { id: 'cover', relativePath: '成果/十二月视觉素材/竖版项目封面最终确认.png', mime: 'image/png', bytes: 78120 },
    ],
    providerJobs: [{ jobId: 'provider-render-01', nodeId: '12', status: '已完成', waiting: false }],
  };
  const failedRun = {
    id: 'run-failure-2026-12-02-002', requestId: 'request-failed', status: 'failed', waiting: true, assets: [],
    recoveredAssets: [{ id: 'provider', relativePath: '恢复记录/供应商阶段的中间预览.png', mime: 'image/png', bytes: 3480 }],
    error: { code: 'model_missing', message: '该工作流没有可用的模型。' },
  };
  const unknownRun = {
    id: 'run-unknown-2026-12-02-003', requestId: 'request-unknown', status: 'submission_unknown', waiting: false, assets: [],
  };
  const calls = [];
  const records = [finalRun, failedRun, unknownRun];
  let projectId, nativeBounds;
  const ui = await openFeedFixture(t, {
    nativeFactory() { assert.fail('The run-history scenario must not start a Codex turn.'); },
    async prepare(engine, fixture) {
      const { snapshot } = await engine.command({
        type: 'create_project', root: projectDirectory(fixture, 'image-project'), name: '运行记录验收', template: 'comfyui',
      });
      projectId = snapshot.selected.project.id;
    },
    async comfyWorkspace(command) {
      assert.equal(command.projectId, projectId);
      if (command.type === 'bind') return { generation: 1 };
      if (command.type === 'layout') { nativeBounds = command.bounds; return null; }
      if (command.type === 'runs') return { runs: records };
      if (command.type === 'feedback') {
        calls.push({ type: 'feedback', runId: command.runId, assetId: command.assetId });
        const target = records.find(run => run.id === command.runId);
        assert(target);
        const path = [...target.assets, ...(target.recoveredAssets ?? [])].find(asset => asset.id === command.assetId)?.relativePath;
        assert(path);
        return { path, text: '请查看本轮生成的竖版封面。', attachments: [] };
      }
      assert.equal(command.type, 'request');
      const request = command.request;
      if (request.type === 'summary') return { runtime: { status: 'ready' } };
      calls.push(request);
      const target = records.find(run => run.id === request.runId);
      assert(target);
      if (request.type === 'read_run') return target;
      assert.equal(request.type, 'stop_run');
      return { ...target, waiting: false, status: request.action === 'cancel_remote' ? 'cancel_requested' : 'needs_reconciliation' };
    },
  });
  const history = '.comfy-workspace .project-controls button';
  const record = '.comfy-run-row button';
  const detail = '.comfy-run-detail';
  const read = () => ui.evaluate(`document.querySelector('${detail}')?.innerText ?? ''`);
  await ui.click('.icon-rail button[aria-label="项目"]');
  await ui.click('.sidebar-project-list button,.project-card', '运行记录验收');
  const panes = () => ui.evaluate(`(() => {
    const rect = selector => document.querySelector(selector).getBoundingClientRect();
    return { canvas: rect('.comfy-native-frame').width, assistant: rect('#node-details-drawer').width,
      total: rect('.comfy-workspace .workbench-body').width, overflow: document.documentElement.scrollWidth - innerWidth };
  })()`);
  for (const [width, height, scale] of [[1460, 960, 1], [1100, 720, 1], [880, 576, 1.25]]) {
    await ui.rpc('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: false });
    await ui.poll(() => ui.evaluate(`innerWidth===${width} && innerHeight===${height} && devicePixelRatio===${scale}
      && document.querySelector('.comfy-workspace .project-statusbar [role=status]')?.textContent === '原生画布已就绪'
      && document.querySelector('.app-shell').classList.contains('app-shell-compact') === ${width <= 1100}`));
    const layout = await panes();
    t.diagnostic(JSON.stringify({ width, height, scale, ...layout }));
    assert.equal(layout.assistant, 360);
    assert(layout.canvas >= 420);
    assert.equal(layout.overflow, 0);
    await ui.poll(() => nativeBounds?.width === layout.canvas);
    if (scale > 1) await ui.screenshot('comfy-130-panes-compact.png');
  }
  const editor = '#task-instruction', note = '请比较两份生成结果，再给出选择建议。';
  const assistantId = await ui.evaluate("document.querySelector('.node-composer').dataset.nodeId");
  assert.equal(assistantId, 'comfy-assistant');
  await ui.fill(editor, note);
  assert.equal(await ui.evaluate(editorText(editor)), note);
  assert(await ui.evaluate(`(() => {
    const run = [...document.querySelectorAll('.comfy-workspace .project-controls button')].find(button => button.textContent === '运行工作流');
    const actions = [run, document.querySelector('.comfy-canvas-footer button'), document.querySelector('.node-composer .session-send')];
    return actions.every(button => {
      const bounds = button.getBoundingClientRect();
      return !button.disabled && button.contains(document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2));
    });
  })()`), 'run, safe close and send are usable at the supported zoom');
  await ui.click(history, '收起助手');
  await ui.poll(async () => { const layout = await panes(); return layout.assistant === 0 && layout.canvas === layout.total && nativeBounds?.width === layout.canvas; });
  await ui.click(history, '打开助手');
  await ui.poll(async () => { const layout = await panes(); return layout.assistant === 360 && nativeBounds?.width === layout.canvas; });
  assert.equal(await ui.evaluate("document.querySelector('.node-composer').dataset.nodeId"), assistantId);
  assert.equal(await ui.evaluate(editorText(editor)), note);
  await ui.rpc('Emulation.clearDeviceMetricsOverride');

  await ui.click(history, '运行记录');
  await ui.click(record, finalRun.id.slice(0, 12));
  assert.match(await read(), /原生工作流完成.*run-complete-2026-12-02-001.*native-prompt-6587/s);
  assert.match(await read(), /原生工作流成果.*成品海报.*竖版项目封面/s);
  assert.doesNotMatch(await read(), /恢复的供应商中间产物/);
  const columns = () => ui.evaluate(`(() => {
    const rows = [...document.querySelectorAll('${detail} .comfy-output')].slice(0, 2);
    return rows.map(item => [item.getBoundingClientRect().left, item.getBoundingClientRect().top]);
  })()`);
  const wide = await columns();
  assert.equal(wide[0][1], wide[1][1]);
  assert(wide[1][0] > wide[0][0]);
  await ui.evaluate('Promise.all(document.getAnimations().map(animation => animation.finished.catch(() => {})))');
  await ui.screenshot('comfy-130-history-wide.png');

  await ui.rpc('Emulation.setDeviceMetricsOverride', { width: 880, height: 576, deviceScaleFactor: 1.25, mobile: false });
  await ui.rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  const narrow = await columns();
  assert.equal(narrow[0][0], narrow[1][0]);
  assert(narrow[1][1] > narrow[0][1]);
  assert.equal(await ui.evaluate(`getComputedStyle(document.querySelector('${detail}')).animationName`), 'none');
  const narrowFit = await ui.evaluate(`(() => {
    const dialog = document.querySelector('dialog.comfy-run-history');
    const list = dialog.querySelector('.comfy-run-list');
    const content = dialog.querySelector('.comfy-run-detail');
    return getComputedStyle(list).display === 'flex' && content.clientHeight >= 250 &&
      dialog.scrollHeight <= dialog.clientHeight + 1 && dialog.scrollWidth <= dialog.clientWidth + 1;
  })()`);
  assert.equal(narrowFit, true);
  await ui.screenshot('comfy-130-history-compact.png');

  await ui.click(record, failedRun.id.slice(0, 12));
  assert.match(await read(), /失败.*原生运行 ID.*未返回.*没有可用的模型/s);
  assert.match(await read(), /暂无可打开的原生成果.*恢复的供应商中间产物.*中间预览/s);
  await ui.screenshot('comfy-130-history-recovered.png');
  await ui.click(`${detail} .comfy-output button`, '打开成果');
  await ui.poll(() => ui.evaluate("document.querySelector('#tab-panels')?.ariaSelected === 'true'"));
  await ui.click(history, '运行记录');
  await ui.click(record, unknownRun.id.slice(0, 12));
  await ui.poll(() => calls.some(call => call.type === 'read_run' && call.runId === unknownRun.id));
  assert.match(await read(), /提交结果待核对.*已停止本地等待/s);
  await ui.click(`${detail} button`, '停止等待');
  await ui.poll(() => calls.some(call => call.type === 'stop_run' && call.action === 'stop_waiting' && call.runId === unknownRun.id));
  await ui.click(`${detail} button`, '请求远端取消');
  await ui.poll(() => calls.some(call => call.type === 'stop_run' && call.action === 'cancel_remote' && call.runId === unknownRun.id));
  await ui.click(record, finalRun.id.slice(0, 12));
  await ui.click('dialog[open] button[aria-label="关闭弹窗"]');
  await ui.poll(() => ui.evaluate("document.activeElement.textContent.includes('运行记录')"));
  await ui.click(history, '运行记录');
  await ui.poll(() => ui.evaluate("!!document.querySelector('dialog[open] .comfy-output')"));
  await ui.click(`${detail} .comfy-output:first-child button`, '打开成果');
  await ui.poll(() => ui.evaluate("document.querySelector('#tab-panels')?.ariaSelected === 'true'"));
  await ui.click(history, '运行记录');
  await ui.poll(() => ui.evaluate("!!document.querySelector('dialog[open] .comfy-output')"));
  await ui.click(`${detail} .comfy-output:nth-child(2) button`, '引用到助手并反馈');
  await ui.poll(() => ui.evaluate("document.querySelector('[aria-label=节点消息]').textContent.includes('请查看本轮生成的竖版封面')"));
  assert.deepEqual(calls.filter(call => call.type === 'feedback'), [
    { type: 'feedback', runId: failedRun.id, assetId: 'provider' },
    { type: 'feedback', runId: finalRun.id, assetId: 'poster' },
    { type: 'feedback', runId: finalRun.id, assetId: 'cover' },
  ]);
});
