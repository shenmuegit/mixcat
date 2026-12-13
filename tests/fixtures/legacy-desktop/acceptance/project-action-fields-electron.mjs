import assert from 'node:assert/strict';
import { editorText } from './human-review-electron-fixture.mjs';
import test from 'node:test';
import { sep } from 'node:path';
import { projectDirectory } from '../src/core/paths.ts';
import { openFeedFixture } from './feed-electron-fixture.mjs';

async function press(app, key, windowsVirtualKeyCode) {
  for (const type of ['keyDown', 'keyUp']) {
    await app.rpc('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode,
      ...(key === 'Enter' && type === 'keyDown' ? { text: '\r' } : {}) });
  }
}

test('the Mixcat titlebar keeps a 16 px brand mark beside the title in each theme', async t => {
  const f = await openFeedFixture(t);
  for (const [theme, deviceScaleFactor] of [['light', 1], ['dark', 1.25], ['violet', 1.25]]) {
    await f.rpc('Emulation.setDeviceMetricsOverride', { width: 1100, height: 720, deviceScaleFactor, mobile: false });
    const layout = await f.evaluate(`(() => {
      document.documentElement.dataset.theme = ${JSON.stringify(theme)};
      const bar = document.querySelector('.window-titlebar');
      const mark = bar.querySelector('svg');
      const title = bar.querySelector('span');
      if (!mark || !title) return null;
      const markBox = mark.getBoundingClientRect();
      const textBox = title.getBoundingClientRect();
      const style = getComputedStyle(bar);
      return {
        height: bar.getBoundingClientRect().height, width: markBox.width, logoHeight: markBox.height,
        gap: textBox.left - markBox.right, title: title.textContent,
        sameMark: mark.querySelector('path').getAttribute('d') === document.querySelector('.icon-rail .pixel-cat path').getAttribute('d'),
        currentColor: getComputedStyle(mark).color === style.color,
        drag: style.getPropertyValue('-webkit-app-region'), focusTargets: bar.querySelectorAll('button, a, [tabindex]').length,
      };
    })()`);
    assert.deepEqual(layout, {
      height: 32, width: 16, logoHeight: 16, gap: 8, title: 'Mixcat',
      sameMark: true, currentColor: true, drag: 'drag', focusTargets: 0,
    }, theme);
  }
});

test('template radios align with their titles and fade on native keyboard selection', async t => {
  const creates = [];
  const f = await openFeedFixture(t, { onCommand(command) { if (command.type === 'create_project') creates.push(command); } });
  await f.rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await f.click('.icon-rail button', '项目');
  await f.click('.projects-page button', '新建项目');
  const metrics = () => f.evaluate(`[...document.querySelectorAll('input[name=template]')].map(radio => {
    const title = radio.closest('label').querySelector('.template-choice-heading > strong');
    const marker = radio.getBoundingClientRect(), heading = title.getBoundingClientRect();
    const centerDifference = Math.abs((marker.top + marker.bottom - heading.top - heading.bottom) / 2);
    return { width: marker.width, height: marker.height, centerDifference: Math.round(centerDifference * 100) / 100 };
  })`);
  const initial = await metrics();
  assert.equal(initial.length, 4);
  assert(initial.every(radio => radio.width === 16 && radio.height === 16 && radio.centerDifference <= 1), JSON.stringify(initial));

  await f.evaluate(`(() => {
    document.querySelector('.project-create-form .input-with-button button').focus();
    document.querySelector('.template-choices').addEventListener('transitionrun', event => {
      if (event.pseudoElement === '::after' && event.propertyName === 'opacity') event.target.dataset.dotFaded = '';
    });
  })()`);
  const selectedState = () => f.evaluate(`(() => {
    const selected = [...document.querySelectorAll('input[name=template]:checked')];
    const focused = document.activeElement;
    return {
      count: selected.length, selected: selected[0]?.value, focused: focused === selected[0],
      outline: getComputedStyle(focused.closest('label')).outlineWidth,
      duration: getComputedStyle(focused, '::after').transitionDuration,
    };
  })()`);
  await press(f, 'Tab', 9);
  const before = await selectedState();
  assert(before.focused && before.count === 1 && before.outline === '2px');
  await press(f, 'ArrowRight', 39);
  const after = await selectedState();
  assert(after.focused && after.count === 1 && after.selected !== before.selected);
  assert.equal(after.duration, '0.12s');
  await f.poll(() => f.evaluate('document.querySelector("input[name=template]:checked").hasAttribute("data-dot-faded")'));
  assert.deepEqual(await metrics(), initial);
  await f.screenshot('template-radio-keyboard.png');

  await f.rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await press(f, 'ArrowRight', 39);
  assert.equal((await selectedState()).duration, '0s');
  await f.rpc('Emulation.setEmulatedMedia', { features: [{ name: 'forced-colors', value: 'active' }] });
  assert.equal(await f.evaluate('getComputedStyle(document.querySelector("input[name=template]:checked")).appearance'), 'auto');
  await press(f, 'Escape', 27);
  await f.poll(() => f.evaluate('!document.querySelector(".project-create-dialog[open]")'));
  assert.equal(creates.length, 0);
  assert.equal((await f.engine.command({ type: 'snapshot' })).snapshot.projects.length, 0);
});

test('project fields retain invalid input and attach errors to the affected field', async t => {
  const creates = [];
  const f = await openFeedFixture(t, { onCommand(command) { if (command.type === 'create_project') creates.push(command); } });
  const name = '.project-create-form .project-create-field:first-child input';
  const directory = '.project-create-form .input-with-button input';
  const submit = '.project-create-form .modal-actions .primary';
  const invalidName = '项目名称'.repeat(26);
  const validName = '字段反馈验收';
  const projectCount = async () => (await f.engine.command({ type: 'snapshot' })).snapshot.projects.length;
  await f.click('.icon-rail button', '项目');
  assert.deepEqual(await f.evaluate(`[...document.querySelectorAll('.project-home .page-heading > button,.project-home .empty-workspace > button')].map(button => {
    const style = getComputedStyle(button);
    return [style.fontSize, style.lineHeight, style.fontWeight];
  })`), [['14px','20px','600'], ['14px','20px','600']]);
  await f.click('.projects-page button', '新建项目');
  await f.poll(() => f.evaluate('!!document.querySelector(".project-create-dialog[open]")'));
  assert.deepEqual(await f.evaluate(`['.project-home h1','.project-create-dialog h2','.project-create-form .button.primary'].map(selector => {
    const style = getComputedStyle(document.querySelector(selector));
    return [style.fontSize, style.lineHeight, style.fontWeight];
  })`), [['24px','32px','600'], ['24px','32px','600'], ['14px','20px','600']]);
  assert.equal(await f.evaluate(`(() => {
    const style = getComputedStyle(document.querySelector('.project-create-form .input-with-button button'));
    return style.fontSize + '/' + style.lineHeight;
  })()`), '14px/20px');
  assert.equal(await f.evaluate('getComputedStyle(document.querySelector(".template-choice small")).fontVariantNumeric'), 'tabular-nums');
  await f.screenshot('project-form-initial.png');
  assert.equal(await f.evaluate(`document.querySelector(${JSON.stringify(directory)}).placeholder`), '');
  assert.doesNotMatch(await f.evaluate('document.querySelector(".project-create-form").innerText'), /创建后检查此模板需要的能力|全部已有时直接进入项目/);
  await f.fill(directory, 'C:/mixcat-issue-342-validation');
  await f.fill(name, invalidName);
  assert.equal(await f.evaluate(`document.querySelector(${JSON.stringify(name)}).value`), invalidName);
  await f.click(submit);
  const invalid = selector => f.evaluate(`(() => {
    const input=document.querySelector(${JSON.stringify(selector)});
    return { focused:input===document.activeElement, invalid:input.getAttribute('aria-invalid'),
      errors:[...input.closest('.project-create-field').querySelectorAll('[role=alert]')].map(e=>e.textContent),
      described:[...input.closest('.project-create-field').querySelectorAll('[role=alert]')].every(e=>input.getAttribute('aria-describedby')?.split(' ').includes(e.id)) };
  })()`);
  await f.poll(async () => (await invalid(name)).focused);
  assert.deepEqual(await invalid(name), { focused: true, invalid: 'true', errors: ['项目名称不能超过 100 个字符。'], described: true });
  assert.equal(await projectCount(), 0);
  assert.equal(creates.length, 0);
  await f.fill(name, '名称'.repeat(50) + ' ');
  assert.equal((await invalid(name)).invalid, null);

  await f.fill(name, validName);
  await f.click('.template-choice', '内容创作');
  await f.evaluate(`document.querySelector(${JSON.stringify(directory)}).focus()`);
  await press(f, 'Enter', 13);
  await f.poll(async () => (await invalid(directory)).invalid === 'true');
  const failedPath = await invalid(directory);
  assert(failedPath.focused && failedPath.described);
  assert.deepEqual(failedPath.errors, ['请选择非 C 盘的本地项目绝对路径。']);
  assert.equal(await f.evaluate('!!document.querySelector(".error-banner")'), false);
  assert.equal(await f.evaluate(`document.querySelector(${JSON.stringify(name)}).value`), validName);
  assert.equal(await f.evaluate('document.querySelector("input[name=template]:checked").value'), 'content-creation');
  assert.deepEqual(await f.evaluate(`[${JSON.stringify(name)},${JSON.stringify(directory)},${JSON.stringify(submit)}].map(selector=>{
    const e=document.querySelector(selector), style=getComputedStyle(e);return [e.getBoundingClientRect().height,style.borderRadius];
  })`), [[36, '8px'], [36, '8px'], [36, '8px']]);
  await f.screenshot('project-field-error.png');

  const destination = projectDirectory(f.fixture, 'created-projÉct');
  const selected = (sep === '\\' ? destination.toLowerCase() : destination) + sep + sep + '.';
  f.rejectNext(command=>command.type==='create_project', "EACCES: permission denied, mkdir '" + destination + '-other' + sep + ".mixcat'");
  await f.fill(directory, selected);
  await press(f, 'Enter', 13);
  await f.poll(() => f.evaluate("document.querySelector('.project-create-form > .inline-error')?.textContent.includes('EACCES')"));
  assert.equal((await invalid(directory)).invalid, null);

  f.rejectNext(command=>command.type==='create_project', "EACCES: permission denied, mkdir '" + destination + sep + ".mixcat'");
  await press(f, 'Enter', 13);
  await f.poll(async () => (await invalid(directory)).errors.some(error=>error.includes('检查目录权限')));
  assert((await invalid(directory)).focused);

  const beforeRetry = creates.length;
  const gate = f.hold(command=>command.type==='create_project', { before: true });
  await press(f, 'Enter', 13);
  const request = await gate.arrived;
  assert.equal(request.name, validName);
  assert.equal(request.template, 'content-creation');
  await f.poll(() => f.evaluate(`document.querySelector(${JSON.stringify(submit)})?.disabled`));
  await press(f, 'Enter', 13);
  assert.equal(await projectCount(), 0);
  gate.release();
  await f.poll(async () => (await projectCount()) === 1);
  assert.equal(creates.length, beforeRetry + 1);
});

test('node names use local validation and workflow actions share steady foreground controls', async t => {
  let seeded;
  const f = await openFeedFixture(t, {
    async prepare(engine, fixture) {
      seeded = (await engine.command({ type: 'create_project', root: projectDirectory(fixture, 'workflow'), name: '节点字段验收' })).snapshot.selected;
    },
  });
  const { project, nodes: [node] } = seeded;
  await f.click('.icon-rail button', '项目');
  await f.click('#sidebar-project-list button', project.name);
  await f.click(`.react-flow__node[data-id="${node.id}"] h3`);
  await f.click('#tab-config');
  const name = '#node-config-panel .node-name-field input';
  await f.fill(name, ' ');
  await f.poll(() => f.evaluate(`document.querySelector(${JSON.stringify(name)})?.getAttribute('aria-invalid')==='true'`));
  assert(await f.evaluate(`(() => {
    const input=document.querySelector(${JSON.stringify(name)});
    return document.getElementById(input.getAttribute('aria-describedby'))?.textContent==='请填写节点名称。';
  })()`));
  await f.screenshot('node-name-validation.png');
  await f.fill(name, node.name);
  await f.poll(() => f.evaluate(`!document.querySelector(${JSON.stringify(name)})?.hasAttribute('aria-invalid')`));
  await f.click('#tab-conversation');
  await f.fill('#task-instruction', '核验发送按钮');
  const style = selector => f.evaluate(`(() => {
    const button=document.querySelector(${JSON.stringify(selector)}), styles=getComputedStyle(button);
    return { height:button.getBoundingClientRect().height, radius:styles.borderRadius, transition:styles.transitionDuration };
  })()`);
  const send = '.session-send';
  assert.deepEqual(await style(send), { height: 36, radius: '8px', transition: '0.12s, 0.12s' });
  await f.rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  assert.equal((await style(send)).transition, '0s');
  await f.rpc('DOM.enable');
  await f.rpc('CSS.enable');
  const { root } = await f.rpc('DOM.getDocument');
  const { nodeId } = await f.rpc('DOM.querySelector', { nodeId: root.nodeId, selector: send });
  await f.rpc('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: ['active'] });
  assert.equal(await f.evaluate(`getComputedStyle(document.querySelector(${JSON.stringify(send)})).transform`), 'none');
  await f.rpc('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [] });
  await f.rpc('Emulation.setEmulatedMedia', { features: [] });
  await f.click('.workflow-reset-action');
  await f.poll(() => f.evaluate('!!document.querySelector("dialog[open] .workflow-reset-content")'));
  const reset = await style('dialog[open] .workflow-reset-content .button.primary');
  assert.equal(reset.height, 36);
  assert.equal(reset.radius, '8px');
  await press(f, 'Escape', 27);
  await f.poll(() => f.evaluate('!document.querySelector("dialog[open]")'));
  assert.equal(await f.evaluate(editorText('#task-instruction')), '核验发送按钮');
});
