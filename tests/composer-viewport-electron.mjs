import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { openFeedFixture } from './feed-electron-fixture.mjs';
import { editorText } from './human-review-electron-fixture.mjs';
import { projectDirectory } from '../src/core/paths.ts';

const query = selector => `document.querySelector(${JSON.stringify(selector)})`;
const editor = '#task-instruction';
const send = '.session-send';
const add = '.session-attach';
const rail = '.session-attachments .attachment-list:not(.session-file-attachments)';
const history = '.session-scroll';
const title = '.session-node-title h2';
const inputScroll = '.session-editor .cm-scroller';
const longNodeName = '跨部门上线资料核对需求与缺陷复核发布记录更新实施交接和项目成员最终验收确认'.repeat(3).slice(0, 80);
const copy = Array.from({ length: 21 }, (_, index) => `附件核对说明第 ${index + 1} 行`).join('\n');
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR42mNgAAAAAgAB4iG8MwAAAABJRU5ErkJggg==';

const layouts = [
  { template: 'workflow', longTitle: false }, { template: 'workflow', longTitle: true },
  { template: 'comfyui', longTitle: false }, { template: 'comfyui', longTitle: true },
  { template: 'comfyui', longTitle: true, state: 'paused' }, { template: 'comfyui', longTitle: true, state: 'pausing' },
];
for (const { template, longTitle, state: nodeStatus = 'running' } of layouts) {
  test(`094 and 095 keep a ${nodeStatus} ${template} composer usable with a ${longTitle ? 'long' : 'short'} title`, async t => {
    const comfy = template === 'comfyui';
    const projectName = comfy ? '图像助手长消息验收' : '工作流长消息验收';
    const submitted = [];
    let project, node, selections, nextSelection = 0;
    const app = await openFeedFixture(t, {
      async prepare(engine, fixture) {
        const reply = await engine.command({ type: 'create_project', name: projectName,
          root: projectDirectory(fixture, template), ...(comfy ? { template } : {}) });
        project = reply.snapshot.selected.project;
        const state = engine.states.get(project.id);
        node = state.nodes[0];
        if (longTitle) node.name = longNodeName;
        node.status = nodeStatus;
        node.threadId = 'active-thread';
        const createdAt = new Date(1795161600000).toISOString();
        const task = { nodeId: node.id, nodeSnapshot: node, attempt: 1, result: null, error: null,
          createdAt, finishedAt: null, runId: 'fixture-run', terminal: null };
        state.tasks.push({ ...task, id: 'active', status: nodeStatus === 'paused' ? 'paused' : 'running',
          pauseRequested: nodeStatus === 'pausing', instruction: '核对提交内容', input: [], threadId: node.threadId, turnId: 'active-turn' });
        for (let index = 0; index < 4; index++) {
          const text = `等待回复后发送的第 ${index + 1} 条消息`;
          state.tasks.push({ ...task, id: `waiting-${index}`, status: 'queued', userMessage: true,
            instruction: text, input: [{ type: 'text', text }], threadId: null, turnId: null });
        }
        for (let index = 0; index < 24; index++) {
          const text = `保留阅读位置的第 ${index + 1} 条回复。`;
          state.conversation.push({ id: `saved-${index}`, seq: index + 1, nodeId: node.id,
            taskId: null, threadId: null, turnId: null, itemId: null, direction: 'output',
            status: 'completed', source: { kind: 'node', nodeId: node.id }, createdAt, text, content: {} });
        }
        const path = join(project.root, '样例附件.png');
        writeFileSync(path, Buffer.from(png, 'base64'));
        const media = Array.from({ length: 8 }, (_, index) => ({ type: 'localImage', path,
          mixcatAttachment: { artifact_id: `media-${index}`, name: `附件 ${index + 1}.png`, path } }));
        const documents = Array.from({ length: 5 }, (_, index) => {
          const name = `需复核的完整交接材料与原始引用说明 ${index + 1}.txt`;
          const path = join(project.root, name);
          writeFileSync(path, name);
          return { type: 'text', text: name, mixcatAttachment: { artifact_id: `file-${index}`, name, path } };
        });
        selections = [media.slice(0, 7), media.slice(7), documents.slice(0, 4), documents.slice(4)];
      },
      attachments: {
        choose(projectId, nodeId) {
          assert.deepEqual([projectId, nodeId], [project.id, node.id]);
          const result = selections[nextSelection++];
          if (!result) throw new Error('这个文件暂时无法读取。');
          return result;
        },
        preview(projectId, nodeId, artifactId) {
          assert.deepEqual([projectId, nodeId], [project.id, node.id]);
          assert(selections.flat().some(item => item.mixcatAttachment.artifact_id === artifactId));
          return { mime: 'image/png', url: `data:image/png;base64,${png}#${artifactId}` };
        },
      },
      onCommand(command) { if (command?.type === 'send_message') submitted.push(command); },
      ...(comfy ? { comfyWorkspace(command) {
        if (command.type === 'bind') return { generation: 1 };
        if (command.type === 'layout') return null;
        if (command.type === 'runs') return { runs: [] };
        assert.equal(command.request.type, 'summary');
        return { runtime: { status: 'ready' } };
      } } : {}),
    });
    const { click, evaluate, fill, poll, pressKey, rpc, screenshot } = app;
    await rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
    await click('.icon-rail button[aria-label="项目"]');
    await click('#sidebar-project-list button,.project-card', projectName);
    if (!comfy) await click(`.react-flow__node[data-id="${node.id}"] h3`);
    await poll(() => evaluate(`${query('.session-queue')}?.children.length === 4`));
    await click(add, '添加附件');
    await poll(() => evaluate(`!!${query('[data-attachment-id="media-6"]')}`));
    await fill(editor, copy);
    assert.equal(await evaluate(editorText(editor)), copy);
    assert(await evaluate(`(() => {
      const context = ${query('.session-composer-context')};
      const input = ${query(inputScroll)};
      return context.scrollHeight > context.clientHeight && ${query(history)}.clientHeight >= 96 && ${longTitle ? 'input.clientHeight >= 66' : 'input.clientHeight === 132'}
        && input.scrollHeight > input.clientHeight && ${query(send)}.getBoundingClientRect().bottom <= innerHeight;
    })()`), 'a regular window keeps history, editing, the queue and the bottom controls usable together');

    // The Comfy assistant reaches its CSS minimum width at a smaller content viewport.
    const viewportWidth = comfy && longTitle ? 800 : 880;
    await rpc('Emulation.setDeviceMetricsOverride', { width: viewportWidth, height: 576, deviceScaleFactor: 1.25, mobile: false });
    await poll(() => evaluate(`innerWidth === ${viewportWidth} && !!${query('.app-shell-compact .node-composer')}`));
    if (!comfy) {
      await evaluate(`${query('.drawer-resizer')}.focus()`);
      for (let index = 0; index < 5; index++) await pressKey('ArrowRight', 'ArrowRight', 39);
    }
    await poll(() => evaluate(`${query('#node-details-drawer')}.getBoundingClientRect().width === ${comfy && !longTitle ? 360 : 320}`));
    await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    const layout = await evaluate(`(() => {
      function button(selector) {
        const el = document.querySelector(selector), r = el.getBoundingClientRect();
        return { height: r.height, bottom: r.bottom, hit: el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) };
      }
      const scroll = ${query(history)}, input = ${query(inputScroll)}, title = ${query(title)};
      const controls = document.querySelector('.detail-heading .node-controls').getBoundingClientRect();
      const tabs = document.querySelector('.detail-tabs').getBoundingClientRect();
      return { messages: scroll.clientHeight, input: input.clientHeight, inputScrollable: input.scrollHeight > input.clientHeight,
        title: [title.clientHeight, title.scrollHeight], controlsBottom: controls.bottom, tabsTop: tabs.top,
        add: button(${JSON.stringify(add)}), send: button(${JSON.stringify(send)}), height: innerHeight };
    })()`);
    t.diagnostic(JSON.stringify(layout));
    await screenshot(`094-queue-${template}.png`);
    assert(layout.add.hit && layout.send.hit && layout.send.bottom <= layout.height && layout.add.height === 32 && layout.send.height === 36,
      'both actions stay at their full size and take the pointer');
    assert(layout.messages >= 44 && layout.input >= 66 && layout.inputScrollable,
      'history and at least three editor lines remain separately scrollable');
    assert(layout.controlsBottom <= layout.tabsTop, 'shrinking the title leaves the node controls and tabs separated');

    if (nodeStatus !== 'running') {
      const context = '.session-composer-context';
      await evaluate(`${query(context)}.scrollTop = 0`);
      assert(await evaluate(`${query(context + ' .session-delivery-note')}.textContent.includes('启用节点后处理')`));
      if (nodeStatus === 'pausing') {
        assert(await evaluate(`${query(context + ' .field-note')}.textContent.includes('等待原生轮次停止')`));
      }
      await click(send, '发送');
      await poll(() => submitted.length === 1);
      return;
    }

    if (longTitle) {
      assert.equal(await evaluate(`${query(title)}.textContent`), longNodeName);
      assert(layout.title[0] < layout.title[1], 'the full node name remains available without taking space from the composer');
      await evaluate(`${query('.session-node-title button[aria-label="收起节点详情"]')}.focus()`);
      await pressKey('Tab', 'Tab', 9, 8);
      assert(await evaluate(`document.activeElement === ${query(title)}`), 'the overflowing title is reachable by keyboard');
      await pressKey('End', 'End', 35);
      await poll(() => evaluate(`(() => { const name = ${query(title)}; return name.scrollTop + name.clientHeight >= name.scrollHeight - 1; })()`));
    }

    await evaluate(`${query(inputScroll)}.scrollTop = 88`);
    await poll(() => evaluate(`${query(inputScroll)}.scrollTop === 88`));
    await click('#tab-config');
    await click('#tab-conversation');
    assert.equal(await evaluate(editorText(editor)), copy);
    assert.equal(await evaluate(`${query(inputScroll)}.scrollTop`), 88, 'configuration preserves the current composer scroll');

    await evaluate(`${query(history)}.scrollTop = 96`);
    await poll(() => evaluate(`${query(history)}.scrollTop === 96`));
    await fill(editor, copy.split('\n').slice(0, 3).join('\n'));
    await fill(editor, copy);
    assert.equal(await evaluate(`${query(history)}.scrollTop`), 96, 'growing the editor preserves the old reading position');

    await click(add, '添加附件');
    const added = '[data-attachment-id="media-7"] button[aria-label^="预览"]';
    const visibleAttachment = () => evaluate(`(() => {
      const el = ${query(added)};
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    })()`);
    await poll(visibleAttachment).catch(async error => {
      t.diagnostic(await evaluate(`JSON.stringify((() => {
        const context = ${query('.session-composer-context')}, list = ${query(rail)}, button = ${query(added)};
        const rect = element => element?.getBoundingClientRect().toJSON();
        return { context: rect(context), list: rect(list), button: rect(button),
          top: context.scrollTop, left: list.scrollLeft, jump: rect(${query('.session-jump-latest')}) };
      })())`));
      await screenshot(`095-attachments-clipped-${template}.png`);
      throw error;
    });
    assert.equal(await evaluate(`${query(history)}.scrollTop`), 96, 'revealing a new attachment leaves history where the user was reading');
    await screenshot(`095-attachments-${template}.png`);

    const last = '[data-attachment-id="media-6"]';
    const preview = `${last} button[aria-label^="预览"]`;
    await evaluate(`${query(preview)}.focus()`);
    assert(await evaluate(`${query(rail)}.scrollLeft > 0`));
    await pressKey('Enter', 'Enter', 13);
    await poll(() => evaluate(`${query('dialog[open] img')}?.src.endsWith('#media-6')`));
    await pressKey('Escape', 'Escape', 27);
    await poll(() => evaluate(`document.activeElement === ${query(preview)}`));
    await click(`${last} button[aria-label^="移除附件"]`);
    await poll(() => evaluate(`!${query(last)}`));

    await click(add, '添加附件');
    await poll(() => evaluate(`!!${query('[data-attachment-id="file-3"]')}`));
    await click(add, '添加附件');
    const wrappedFile = '[data-attachment-id="file-4"] button[aria-label^="移除附件"]';
    await poll(() => evaluate(`!!${query(wrappedFile)}`));
    assert(await evaluate(`(() => {
      const first = ${query('[data-attachment-id="file-0"]')}.getBoundingClientRect();
      const control = ${query(wrappedFile)}, r = control.getBoundingClientRect();
      return r.top > first.bottom && control.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    })()`), 'a newly added file on a later wrapped row also scrolls into view');
    await evaluate(`${query('.session-composer-context')}.scrollTop = 0`);
    await click(add, '添加附件');
    const attachmentError = '.session-composer-context [role="alert"]';
    await poll(() => evaluate(`${query(attachmentError)}?.textContent.includes('这个文件暂时无法读取。')`));
    assert(await evaluate(`(() => {
      const el = ${query(attachmentError)}, r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.x + 6, r.y + 8));
    })()`), 'a rejected file selection reveals the inline error even above a full queue');
    assert.equal(await evaluate(editorText(editor)), copy);
    assert.equal(submitted.length, 0);
    await click(send, '发送');
    await poll(() => submitted.length === 1);
    assert.deepEqual(submitted[0].input.flatMap(value => value.mixcatAttachment ? [value.mixcatAttachment.artifact_id] : []),
      ['media-0', 'media-1', 'media-2', 'media-3', 'media-4', 'media-5', 'media-7', 'file-0', 'file-1', 'file-2', 'file-3', 'file-4']);
  });
}
