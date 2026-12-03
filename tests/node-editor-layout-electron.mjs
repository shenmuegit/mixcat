import assert from 'node:assert/strict';
import test from 'node:test';
import { projectDirectory } from '../src/core/paths.ts';
import { openFeedFixture } from './feed-electron-fixture.mjs';

const creationDialog = 'dialog.node-create-dialog[open]';
const discardDialog = 'dialog[open][aria-label="放弃未保存的输入？"]';

async function pressKey(app, key, code, windowsVirtualKeyCode) {
  for (const type of ['keyDown', 'keyUp']) await app.rpc('Input.dispatchKeyEvent', {
    type, key, code, windowsVirtualKeyCode, ...(type === 'keyDown' && key === 'Enter' ? { text: '\r' } : {}),
  });
}

async function assertDiscardConfirmation(app) {
  await app.poll(() => app.evaluate(`document.activeElement.closest(${JSON.stringify(discardDialog)}) && document.activeElement.textContent === '继续编辑'`));
  assert(await app.evaluate(`!!document.querySelector(${JSON.stringify(creationDialog)})`));
}

async function openNodeMenu(app, selector) {
  await app.poll(() => app.evaluate(`(() => {
    const target = document.querySelector(${JSON.stringify(selector)});
    if (!target?.getClientRects().length) return false;
    target.focus();
    return target === document.activeElement;
  })()`));
  for (const type of ['keyDown', 'keyUp']) {
    await app.rpc('Input.dispatchKeyEvent', { type, key: 'F10', code: 'F10', windowsVirtualKeyCode: 121, modifiers: 8 });
  }
  await app.poll(() => app.evaluate("!!document.querySelector('[role=menu][aria-label=画布操作]')"));
}

async function nameNode(app, name) {
  const { fill, poll, evaluate } = app;
  await fill('dialog[open] input[placeholder="给这个会话起一个名字"]', name);
  await poll(() => evaluate("!!document.querySelector('dialog[open] select[aria-label=模型] option[value=fixture-model]')"));
  await evaluate(`(() => {
    const select = document.querySelector('dialog[open] select[aria-label=模型]');
    select.value = 'fixture-model';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
}

test('node creation keeps its actions visible while roles and capabilities scroll', async t => {
  let project;
  const creates = [];
  const app = await openFeedFixture(t, {
    onCommand(command) { if (command.type === 'save_node') creates.push(command); },
    async prepare(engine, fixture) {
      project = (await engine.command({ type: 'create_project', name: '节点编辑验收',
        root: projectDirectory(fixture, 'node-editor-workspace') })).snapshot.selected.project;
    },
  });
  const { click, evaluate, fill, poll, rpc, screenshot } = app;
  await click('.icon-rail button', '项目');
  await click('#sidebar-project-list button', project.name);
  await rpc('Emulation.setDeviceMetricsOverride', { width: 1100, height: 720, deviceScaleFactor: 1.25, mobile: false });
  await openNodeMenu(app, '.flow-wrap');
  await click('[role=menuitem]', '新增节点');
  const width = await evaluate("document.querySelector('dialog[open]').getBoundingClientRect().width");
  assert.equal(width, 440);
  const metrics = () => evaluate(`(() => {
    const dialog = document.querySelector('dialog[open]');
    const body = dialog.querySelector('.node-create-scroll');
    const footer = dialog.querySelector('.modal-actions');
    const buttons = [...footer.querySelectorAll('button')];
    const header = dialog.querySelector('.modal-heading').getBoundingClientRect();
    const bottom = footer.getBoundingClientRect();
    return { header: header.top, footer: bottom.top, scroll: body.scrollTop, canScroll: body.scrollHeight > body.clientHeight,
      fits: header.top >= 0 && bottom.bottom <= innerHeight, heights: buttons.map(button => button.getBoundingClientRect().height) };
  })()`);
  await poll(() => evaluate("document.querySelector('dialog[open]').getAnimations().every(animation => animation.playState !== 'running')"));
  const initial = await metrics();
  assert(initial.canScroll && initial.fits);
  assert.deepEqual(initial.heights, [32, 32]);
  const location = '.node-project-location';
  assert.equal(await evaluate(`document.querySelector('dialog[open] ${location} code').textContent`), project.root);
  assert(await evaluate(`!document.querySelector('dialog[open] ${location} :is(input,textarea,[contenteditable])')`));
  await evaluate("document.querySelector('.node-create-scroll').scrollTop = 10000");
  const scrolled = await metrics();
  assert(scrolled.scroll > 0 && scrolled.header === initial.header && scrolled.footer === initial.footer);
  await screenshot('node-creation-footer.png');
  const catalog = app.hold(command => command.type === 'catalog', { before: true });
  app.rejectNext(command => command.type === 'catalog', '本次目录已取消');
  await click('dialog[open] .capability-reload', '刷新可用能力');
  await catalog.arrived;
  await click('dialog[open] .modal-actions button', '取消');
  await poll(() => evaluate("!document.querySelector('dialog[open]') && document.activeElement.matches('.flow-wrap')"));
  catalog.release();
  assert.equal(creates.length, 0);

  await openNodeMenu(app, '.flow-wrap');
  await click('[role=menuitem]', '新增节点');
  const name = 'dialog[open] input[placeholder="给这个会话起一个名字"]';
  await fill(name, '交接资料核对');
  await poll(() => evaluate("!!document.querySelector('dialog[open] select[aria-label=模型] option[value=fixture-model]')"));
  app.rejectNext(command => command.type === 'catalog', '模拟目录刷新失败');
  await click('dialog[open] .capability-reload', '刷新可用能力');
  await poll(() => evaluate("document.querySelector('dialog[open] [role=alert]')?.textContent.includes('模拟目录刷新失败')"));
  assert(await evaluate("!document.querySelector('dialog[open] select[aria-label=模型] option[value=fixture-model]')"));
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(name)}).value`), '交接资料核对');
  await click('dialog[open] .capability-reload', '重试');
  await nameNode(app, '交接资料核对');
  assert(!await evaluate("document.querySelector('.error-banner')?.textContent.includes('本次目录已取消')"));
  const creation = app.hold(command => command.type === 'save_node', { before: true });
  app.rejectNext(command => command.type === 'save_node', '模拟创建失败');
  const submit = 'dialog[open] button[type=submit]';
  const widths = () => evaluate("[...document.querySelectorAll('dialog[open] .modal-actions button')].map(button => button.offsetWidth)");
  const idleWidths = await widths();
  await click(submit);
  await creation.arrived;
  assert.deepEqual(await widths(), idleWidths);
  assert(await evaluate("[...document.querySelectorAll('dialog[open] :is(input, textarea, select)')].every(field => field.matches(':disabled'))"));
  assert(await evaluate("[...document.querySelectorAll('dialog[open] :is(.dialog-close, .modal-actions button)')].every(button => button.disabled)"));
  const assertEscapeKeepsForm = async () => {
    for (let attempt = 1; attempt <= 3; attempt++) {
      await pressKey(app, 'Escape', 'Escape', 27);
      assert(await evaluate(`!!document.querySelector(${JSON.stringify(creationDialog)})`), `Escape ${attempt} must keep the pending form open`);
      assert.equal(await evaluate("document.querySelectorAll('dialog[open]').length"), 1);
    }
  };
  await assertEscapeKeepsForm();
  creation.release();
  await poll(() => evaluate(`document.querySelector('dialog[open] [role=alert]')?.textContent.includes('模拟创建失败') && document.activeElement.matches(${JSON.stringify(submit)})`));
  assert.equal(await evaluate("document.querySelector('dialog[open] input[placeholder=给这个会话起一个名字]').value"), '交接资料核对');
  await click('dialog[open] .modal-actions button', '取消');
  await assertDiscardConfirmation(app);
  await click(`${discardDialog} .modal-actions button`, '继续编辑');
  assert(await evaluate("document.querySelector('dialog[open]').textContent.includes('模拟创建失败')"));
  const retry = app.hold(command => command.type === 'save_node', { before: true });
  await click('dialog[open] .modal-actions button', '创建节点');
  const retryCommand = await retry.arrived;
  assert.equal(retryCommand.node.id, creates[0].node.id);
  await pressKey(app, 'Enter', 'Enter', 13);
  await pressKey(app, 'Tab', 'Tab', 9);
  await assertEscapeKeepsForm();
  assert.equal(creates.length, 2);
  retry.release();
  await poll(() => evaluate("!document.querySelector('dialog[open]') && document.querySelector('.session-node-title h2')?.textContent === '交接资料核对'"));
  assert.equal(creates.length, 2);
  assert.equal(creates[1].projectId, project.id);
  await click('.detail-tabs button', '配置');
  await evaluate("document.querySelector('.drawer-resizer').focus()");
  for (let count = 0; count < 5; count++) {
    for (const type of ['keyDown', 'keyUp']) await rpc('Input.dispatchKeyEvent', { type, key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
  }
  await poll(() => evaluate("document.querySelector('#node-details-drawer').getBoundingClientRect().width === 320"));
  assert.equal(await evaluate(`document.querySelector('.node-config ${location} code').textContent`), project.root);
  assert(await evaluate("document.querySelector('.node-config').scrollWidth <= document.querySelector('.node-config').clientWidth"));
  await evaluate("document.querySelector('.node-config input[aria-label=搜索技能]').focus()");
  const openMotion = () => evaluate(`(() => {
    const style = getComputedStyle(document.querySelector('.node-config .capability-group .capability-list'));
    return [style.transitionDuration, style.animationName];
  })()`);
  assert.deepEqual(await openMotion(), ['0.14s, 0.14s', 'none']);
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  assert.deepEqual(await openMotion(), ['0s', 'none']);
  await screenshot('node-config-narrow.png');

  await openNodeMenu(app, `.react-flow__node[data-id="${creates[1].node.id}"]`);
  await click('[role=menuitem]', '新增关联节点');
  assert(await evaluate("!!document.querySelector('dialog[open] textarea[aria-label=关联条件]')"));
  assert.equal(await evaluate(`document.querySelector('dialog[open] ${location} code').textContent`), project.root);
  await click('dialog[open] .modal-actions button', '取消');
  await poll(() => evaluate(`!document.querySelector('dialog[open]') && document.activeElement.dataset.id === '${creates[1].node.id}'`));
  assert.equal(creates.length, 2);
});

test('long node names wrap without moving the status and close controls in the narrow pane', async t => {
  const names = ['计划', '真实会话文字层级验收的超长中文节点名称可以在窄栏完整阅读',
    'ReviewWorkspaceWithLongReferencePathAndContinuousEnglishCharacters'];
  const nodes = names.map((name, index) => ({ id: crypto.randomUUID(), name, instructions: '核对节点布局。',
    position: { x: index * 300, y: 0 }, tools: [], resultSchema: {}, model: 'fixture-model', skills: [], plugins: [] }));
  let project;
  const app = await openFeedFixture(t, {
    async prepare(engine, fixture) {
      project = (await engine.command({ type: 'create_project', name: '节点标题验收',
        root: projectDirectory(fixture, 'node-title-workspace') })).snapshot.selected.project;
      for (const node of nodes) await engine.command({ type: 'save_node', projectId: project.id, node });
    },
  });
  const { click, evaluate, poll, rpc, screenshot } = app;
  const open = 'button[aria-label="展开节点详情"]';
  const close = 'button[aria-label="收起节点详情"]';
  const focus = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);
  const selected = name => poll(() => evaluate(`document.querySelector('#node-details-drawer:not([hidden]) h2')?.textContent === ${JSON.stringify(name)}`));
  const select = async node => {
    await openNodeMenu(app, `.react-flow__node[data-id="${node.id}"]`);
    await click('[role=menuitem]', '配置此节点');
    await selected(node.name);
  };
  const measure = () => evaluate(`(() => {
    const title = document.querySelector('.session-node-title');
    const heading = title.querySelector('h2');
    const origin = title.getBoundingClientRect().top;
    const status = title.querySelector('.session-node-status').getBoundingClientRect();
    const button = title.querySelector(${JSON.stringify(close)}).getBoundingClientRect();
    const lines = new Map();
    const range = document.createRange();
    for (let index = 0; index < heading.firstChild.length; index++) {
      range.setStart(heading.firstChild, index); range.setEnd(heading.firstChild, index + 1);
      const { top } = range.getBoundingClientRect();
      lines.set(top, (lines.get(top) ?? 0) + 1);
    }
    return { controls: [status.top - origin, button.top - origin], buttonSize: [button.width, button.height],
      lines: [...lines.values()], overflow: heading.scrollWidth > heading.clientWidth || heading.scrollHeight > heading.clientHeight };
  })()`);

  await click('.icon-rail button', '项目');
  await click('#sidebar-project-list button', project.name);
  await rpc('Emulation.setDeviceMetricsOverride', { width: 1100, height: 720, deviceScaleFactor: 1.25, mobile: false });
  await select(nodes[0]);
  await focus('.drawer-resizer');
  for (let step = 0; step < 5; step++) await pressKey(app, 'ArrowRight', 'ArrowRight', 39);
  await poll(() => evaluate("document.querySelector('#node-details-drawer').getBoundingClientRect().width === 320"));
  const short = await measure();
  await focus('.drawer-resizer');
  await pressKey(app, 'Tab', 'Tab', 9);
  assert(await evaluate(`document.activeElement.matches(${JSON.stringify(close)})`), 'a title without overflow adds no tab stop');
  await select(nodes[1]);
  const chinese = await measure();
  await screenshot('006-narrow-chinese-title.png');
  assert(chinese.lines.length > 1 && !chinese.overflow, JSON.stringify(chinese));
  assert.deepEqual(chinese.controls, short.controls, 'The status and close controls stay at the top of the pane.');
  assert.deepEqual(chinese.buttonSize, [32, 32]);
  assert(chinese.lines.at(-1) > 1, JSON.stringify(chinese.lines));
  await focus('.drawer-resizer');
  await pressKey(app, 'Tab', 'Tab', 9);
  assert(await evaluate(`document.activeElement.matches(${JSON.stringify(close)})`), 'a fully visible wrapped title adds no tab stop');
  await select(nodes[2]);
  const english = await measure();
  assert(english.lines.length > 1 && !english.overflow, JSON.stringify(english));
  assert.deepEqual(english.controls, short.controls);

  await focus(close);
  await pressKey(app, 'Enter', 'Enter', 13);
  await poll(() => evaluate(`document.activeElement.matches(${JSON.stringify(open)})`));
  await pressKey(app, 'Enter', 'Enter', 13);
  await selected(nodes[2].name);
});

test('both node creation entry points protect edited input on cancel, close and Escape', async t => {
  let project, source;
  const writes = [];
  const app = await openFeedFixture(t, {
    onCommand(command) { if (['save_node', 'save_edge'].includes(command.type)) writes.push(command); },
    async prepare(engine, fixture) {
      project = (await engine.command({ type: 'create_project', name: '新增节点退出验收',
        root: projectDirectory(fixture, 'node-create-discard-workspace') })).snapshot.selected.project;
      source = { id: crypto.randomUUID(), name: '提供原始资料', instructions: '交付给核对节点。',
        position: { x: 0, y: 0 }, tools: [], resultSchema: {}, model: 'fixture-model', skills: [], plugins: [] };
      await engine.command({ type: 'save_node', projectId: project.id, node: source });
    },
  });
  const { click, evaluate, fill, poll, rpc, screenshot } = app;
  const graph = () => evaluate("['.react-flow__node', '.react-flow__edge'].map(selector => document.querySelectorAll(selector).length)");
  const name = `${creationDialog} input[placeholder="给这个会话起一个名字"]`;
  const instructions = `${creationDialog} textarea[aria-label="职责与指令"]`;
  const model = `${creationDialog} select[aria-label="模型"]`;
  const effort = `${creationDialog} select[aria-label="思考强度"]`;
  const tool = `${creationDialog} input[aria-label="read_history"]`;
  const condition = `${creationDialog} textarea[aria-label="关联条件"]`;
  const footerCancel = `${creationDialog} .node-create-footer button[type=button]`;
  const headerClose = `${creationDialog} button[aria-label="关闭弹窗"]`;
  const value = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).value`);
  const scroll = () => evaluate("document.querySelector('.node-create-scroll').scrollTop");
  const clickDiscardAction = label => click(`${discardDialog} .modal-actions button`, label);
  const waitForSelection = (selector, value) => poll(() => evaluate(`document.querySelector(${JSON.stringify(selector)}).value === ${JSON.stringify(value)}`));
  const setFirstSelectChoice = async (selector, expected) => {
    await evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);
    await pressKey(app, 'ArrowDown', 'ArrowDown', 40);
    await waitForSelection(selector, expected);
  };
  const focused = selector => evaluate(`document.activeElement.matches(${JSON.stringify(selector)})`);
  const escape = () => pressKey(app, 'Escape', 'Escape', 27);
  await click('.icon-rail button', '项目');
  await click('#sidebar-project-list button', project.name);
  await poll(() => evaluate(`!!document.querySelector('.react-flow__node[data-id="${source.id}"]')`));
  const initialGraph = await graph();

  for (const { trigger, menuItem, related } of [
    { trigger: '.flow-wrap', menuItem: '新增节点', related: false },
    { trigger: `.react-flow__node[data-id="${source.id}"]`, menuItem: '新增关联节点', related: true },
  ]) {
    const openCreation = async () => {
      await openNodeMenu(app, trigger);
      await click('[role=menuitem]', menuItem);
      await poll(() => evaluate(`document.querySelector(${JSON.stringify(creationDialog)})?.getAttribute('aria-label') === ${JSON.stringify(menuItem)}`));
    };
    const waitForClose = () => poll(() => evaluate(`!document.querySelector('dialog[open]') && document.activeElement.matches(${JSON.stringify(trigger)})`));

    await openCreation();
    const defaultInstructions = await value(instructions);
    await click(headerClose);
    await waitForClose();

    await openCreation();
    if (related) {
      await fill(condition, '只修改关联条件');
    } else {
      await poll(() => evaluate(`!!document.querySelector(${JSON.stringify(model + ' option[value=fixture-model]')})`));
      await setFirstSelectChoice(model, 'fixture-model');
    }
    await click(footerCancel);
    await assertDiscardConfirmation(app);
    await clickDiscardAction('放弃输入');
    await waitForClose();

    await openCreation();
    assert.equal(await value(name), '');
    assert.equal(await value(model), '');
    if (related) assert.equal(await value(condition), '');
    await fill(name, '这个节点尚未提交');
    await fill(name, '');
    await fill(instructions, '试改职责');
    await fill(instructions, defaultInstructions);
    const defaultTool = `${creationDialog} input[aria-label="get_project_context"]`;
    await click(defaultTool);
    await click(defaultTool);
    if (related) {
      await fill(condition, '试改条件');
      await fill(condition, '');
    }
    await escape();
    await waitForClose();

    await openCreation();
    if (related) await rpc('Emulation.setDeviceMetricsOverride', { width: 420, height: 620, deviceScaleFactor: 1.25, mobile: false });
    await fill(name, '交付资料审阅');
    await fill(instructions, '核对材料并汇报发现。');
    await poll(() => evaluate(`!!document.querySelector(${JSON.stringify(model + ' option[value=fixture-model]')})`));
    await setFirstSelectChoice(model, 'fixture-model');
    await setFirstSelectChoice(effort, 'medium');
    await click(tool);
    if (related) await fill(condition, '成果需要独立核对时交给此节点');
    const lastField = related ? condition : tool;
    const scrollBefore = await scroll();
    assert(scrollBefore > 0);
    const assertInputs = async () => {
      assert.equal(await value(name), '交付资料审阅');
      assert.equal(await value(instructions), '核对材料并汇报发现。');
      assert.equal(await value(model), 'fixture-model');
      assert.equal(await value(effort), 'medium');
      assert(await evaluate(`document.querySelector(${JSON.stringify(tool)}).checked`));
      if (related) assert.equal(await value(condition), '成果需要独立核对时交给此节点');
      assert.equal(await scroll(), scrollBefore);
    };

    await click(footerCancel);
    await assertDiscardConfirmation(app);
    await clickDiscardAction('继续编辑');
    await poll(() => focused(footerCancel));
    await assertInputs();
    await click(headerClose);
    await assertDiscardConfirmation(app);
    await escape();
    await poll(() => focused(headerClose));
    await assertInputs();
    await evaluate(`document.querySelector(${JSON.stringify(lastField)}).focus({ preventScroll: true })`);
    if (related) await evaluate(`document.querySelector(${JSON.stringify(condition)}).setSelectionRange(2, 7)`);
    await escape();
    await assertDiscardConfirmation(app);
    assert(await evaluate(`(() => {
      const prompt = document.querySelector(${JSON.stringify(discardDialog)}).getBoundingClientRect();
      const footer = document.querySelector('.node-create-footer .modal-actions').getBoundingClientRect();
      return prompt.left >= 0 && prompt.right <= innerWidth && prompt.top >= 0 && prompt.bottom <= innerHeight && footer.bottom <= innerHeight;
    })()`));
    await poll(() => evaluate(`document.querySelector(${JSON.stringify(discardDialog)}).getAnimations().every(animation => animation.playState !== 'running')`));
    await screenshot(related ? 'node-create-discard-related-narrow.png' : 'node-create-discard-normal.png');
    await pressKey(app, 'Enter', 'Enter', 13);
    await poll(() => focused(lastField));
    await assertInputs();
    if (related) {
      assert.deepEqual(await evaluate(`[document.activeElement.selectionStart, document.activeElement.selectionEnd]`), [2, 7]);
      await screenshot('node-create-continue-related-narrow.png');
    }

    await escape();
    await assertDiscardConfirmation(app);
    await clickDiscardAction('放弃输入');
    await waitForClose();
    assert.deepEqual(await graph(), initialGraph);
    assert.deepEqual(writes, []);
    if (related) await rpc('Emulation.clearDeviceMetricsOverride');
    await openCreation();
    assert.equal(await value(name), '');
    assert.equal(await value(instructions), defaultInstructions);
    assert.equal(await value(model), '');
    assert.equal(await value(effort), '');
    assert(!await evaluate(`document.querySelector(${JSON.stringify(tool)}).checked`));
    if (related) assert.equal(await value(condition), '');
    await click(footerCancel);
    await waitForClose();
  }
  assert.deepEqual(writes, []);
});
