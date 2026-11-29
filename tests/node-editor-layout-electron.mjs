import assert from 'node:assert/strict';
import test from 'node:test';
import { projectDirectory } from '../src/core/paths.ts';
import { openFeedFixture } from './feed-electron-fixture.mjs';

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
  creation.release();
  await poll(() => evaluate(`document.querySelector('dialog[open] [role=alert]')?.textContent.includes('模拟创建失败') && document.activeElement.matches(${JSON.stringify(submit)})`));
  assert.equal(await evaluate("document.querySelector('dialog[open] input[placeholder=给这个会话起一个名字]').value"), '交接资料核对');
  await click('dialog[open] .modal-actions button', '取消');
  await openNodeMenu(app, '.flow-wrap');
  await click('[role=menuitem]', '新增节点');
  assert(!await evaluate("document.querySelector('dialog[open]')?.textContent.includes('模拟创建失败')"));
  await nameNode(app, '交接资料核对');
  await click('dialog[open] .modal-actions button', '创建节点');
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
  const animation = () => evaluate("getComputedStyle(document.querySelector('.node-config .capability-group .capability-list')).animationDuration");
  await poll(async () => await animation() === '0.16s');
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  assert.equal(await animation(), '0s');
  await screenshot('node-config-narrow.png');

  await openNodeMenu(app, `.react-flow__node[data-id="${creates[1].node.id}"]`);
  await click('[role=menuitem]', '新增关联节点');
  assert(await evaluate("!!document.querySelector('dialog[open] textarea[aria-label=关联条件]')"));
  assert.equal(await evaluate(`document.querySelector('dialog[open] ${location} code').textContent`), project.root);
  await click('dialog[open] .modal-actions button', '取消');
  await poll(() => evaluate(`!document.querySelector('dialog[open]') && document.activeElement.dataset.id === '${creates[1].node.id}'`));
  assert.equal(creates.length, 2);
});
