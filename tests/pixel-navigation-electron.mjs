import assert from 'node:assert/strict';
import test from 'node:test';
import { projectDirectory } from '../src/core/paths.ts';
import { createCollection, openFeedFixture, reloadFeed } from './feed-electron-fixture.mjs';
import { openCanvasFixture } from './canvas-electron-fixture.mjs';

const rail = label => `.icon-rail button[aria-label="${label}"]`;
const drawer = 'button[aria-controls=workspace-sidebar-content]';
const chart = '.feed-execution-comparison';
const day = weekday => `${chart} .feed-execution-day:nth-child(${weekday})`;
const details = 'dialog[aria-label="采集执行明细"]';
const readings = `${chart} .feed-execution-readings time`;
const projectCards = '.project-home .project-card';
const projectMore = '.project-home .project-card-more';
const projects = ['像素导航项目', '像素导航测试项目抽屉中截断时仍展示完整的项目名称'];

test('the four left-drawer lists share current-item appearance', async t => {
  const f = await openCanvasFixture(t);
  t.after(() => console.log(JSON.stringify({ test: t.name, fixture: f.fixture })));
  await f.engine.command({ type: 'create_project', name: '抽屉项目', root: projectDirectory(f.fixture, 'drawer-project') });
  await createCollection(f, '抽屉采集');
  await createCollection(f, '另一个采集');
  const { notes } = await f.engine.command({ type: 'get_notes' });
  await f.engine.command({ type: 'update_note', input: { operation: 'create', title: '抽屉笔记', body: '笔记正文',
    request_id: 'drawer-note', expected_revision: notes.revision } });
  f.store.command({ operation: 'create', name: '抽屉画布', requestId: 'drawer-canvas' });
  await reloadFeed(f);
  await f.rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
  await f.rpc('Emulation.setDeviceMetricsOverride', { width: 1460, height: 960, deviceScaleFactor: 1, mobile: false });
  const media = (motion, colors = 'none') => f.rpc('Emulation.setEmulatedMedia', {
    features: [{ name: 'forced-colors', value: colors }, { name: 'prefers-reduced-motion', value: motion }],
  });
  await media('no-preference');

  const rows = [
    ['项目', 'project', '.sidebar-project-list button', '抽屉项目', '.project-view-nav'],
    ['信息流', 'feed', '.sidebar-feed-item', '抽屉采集', '.feed-collection h2'],
    ['笔记', 'notes', '.sidebar-note-list button', '抽屉笔记', '.note-topic'],
    ['画布', 'canvas', '.canvas-item-open', '抽屉画布', '.excalidraw .App-toolbar'],
  ];
  const chooseTheme = async theme => {
    await f.click(rail('设置'));
    await f.click(`.theme-choice:has(input[value=${theme}])`);
    await f.poll(() => f.evaluate(`document.documentElement.dataset.theme === '${theme}'`));
  };
  async function sample([module, name, selector, title, content], photo) {
    await f.click(rail(module));
    const expanded = () => f.evaluate(`document.querySelector('${drawer}')?.getAttribute('aria-expanded') === 'true'`);
    if (!await expanded()) await f.click(drawer);
    const row = JSON.stringify(selector);
    const expectedTitle = JSON.stringify(title);
    await f.poll(() => f.evaluate(`(() => {
      const item = [...document.querySelectorAll(${row})].find(button => !button.disabled && button.textContent.includes(${expectedTitle}));
      if (!item) return false;
      item.focus({ preventScroll: true });
      return document.activeElement === item;
    })()`));
    await f.pressKey('Enter', 'Enter', 13);
    const selected = JSON.stringify(`${selector}[aria-current=page]:not(:disabled)`);
    await f.poll(() => f.evaluate(`!!document.querySelector(${selected}) && !!document.querySelector(${JSON.stringify(content)})`));
    await f.evaluate(`document.querySelector(${selected}).focus({ preventScroll: true })`);
    await f.pressKey('Tab', 'Tab', 9, 8);
    await f.pressKey('Tab', 'Tab', 9);
    await f.poll(() => f.evaluate(`document.activeElement === document.querySelector(${selected}) && document.activeElement.matches(':focus-visible')`));
    const appearance = await f.evaluate(`(async () => {
      const item = document.querySelector(${selected});
      await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
      await Promise.allSettled(item.getAnimations({ subtree: true }).map(animation => animation.finished));
      const style = getComputedStyle(item), corner = getComputedStyle(item, '::before');
      return { background: style.backgroundColor, color: style.color, image: style.backgroundImage, shadow: style.boxShadow,
        visible: corner.visibility, clip: corner.clipPath, motion: corner.transitionDuration, rowMotion: style.transitionDuration,
        start: corner.insetInlineStart,
        focus: item.matches(':focus-visible') && style.outlineStyle === 'solid' ? style.outlineWidth : '' };
    })()`);
    if (photo) await f.screenshot(`drawer-selected-${name}.png`);
    return appearance;
  }
  for (const theme of ['violet', 'dark', 'light']) {
    await chooseTheme(theme);
    const appearances = [];
    for (const row of rows) appearances.push(await sample(row, theme === 'violet'));
    const [project] = appearances;
    for (const [index, appearance] of appearances.entries()) assert.deepEqual(appearance, project, `${theme} ${rows[index][0]}`);
    assert.equal(project.visible, 'visible');
    assert.equal(project.start, '3px');
    assert.equal(project.focus, '2px');
    assert.equal(project.image, 'none');
    assert.equal(project.shadow, 'none');
  }

  await f.rpc('Emulation.setDeviceMetricsOverride', { width: 1100, height: 720, deviceScaleFactor: 1.25, mobile: false });
  await f.poll(() => f.evaluate(`innerWidth === 1100 && devicePixelRatio === 1.25 && !!document.querySelector('.app-shell-compact')`));
  await media('reduce');
  const reduced = await sample(rows[0]);
  assert.deepEqual([reduced.rowMotion, reduced.motion], ['0s', '0s']);
  await media('no-preference', 'active');
  const appearances = [];
  for (const row of rows) appearances.push(await sample(row));
  const [project] = appearances;
  assert.equal(project.motion, '0s');
  assert.equal(project.focus, '2px');
  for (const [index, appearance] of appearances.entries()) assert.deepEqual(appearance, project, `forced colors ${rows[index][0]}`);
  await f.pressKey('Tab', 'Tab', 9);
  await f.poll(() => f.evaluate(`document.activeElement.matches('.canvas-item-menu:focus-visible')`));
  const menu = await f.evaluate(`(() => {
    const sample = document.createElement('button');
    sample.style.cssText = 'background: ButtonFace; color: ButtonText;';
    document.body.append(sample);
    const system = getComputedStyle(sample), action = getComputedStyle(document.activeElement);
    const colors = { actual: [action.backgroundColor, action.color, action.outlineColor],
      expected: [system.backgroundColor, system.color, system.color] };
    sample.remove();
    return colors;
  })()`);
  assert.deepEqual(menu.actual, menu.expected, 'the overlaid action uses a legible system palette and focus ring');
  await f.pressKey('Enter', 'Enter', 13);
  await f.poll(() => f.evaluate(`!!document.querySelector('.canvas-actions [role=menuitem]')`));
  await f.pressKey('Escape', 'Escape', 27);

  await media('no-preference');
  await sample(rows[1]);
  const other = '.sidebar-feed-item[aria-label="另一个采集"]';
  await f.evaluate(`(() => {
    window.drawerSelectionMotion = null;
    document.querySelector(${JSON.stringify(other)}).addEventListener('transitionrun', event => {
      if (event.pseudoElement === '::before' && event.propertyName === 'clip-path') {
        window.drawerSelectionMotion = getComputedStyle(event.target, '::before').transitionDuration;
      }
    });
  })()`);
  await f.click(other);
  await f.poll(() => f.evaluate(`document.querySelector(${JSON.stringify(other)})?.ariaCurrent === 'page' && window.drawerSelectionMotion === '0.12s'`));
});

test('the compiled workspace shows pixel navigation at its existing controls', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-03-10T23:59:59Z') });
  const projectOpens = [];
  const f = await openFeedFixture(t, { onCommand(command) {
    if (command.type === 'snapshot' && command.projectId && !command.background) projectOpens.push(command.projectId);
  }, async prepare(engine, fixture) {
    for (const [index, name] of projects.entries()) {
      await engine.command({ type: 'create_project', name, root: projectDirectory(fixture, `project-${index}`) });
    }
    await createCollection({ engine }, '像素日期采集');
  } });
  await f.rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
  await f.rpc('Emulation.setTimezoneOverride', { timezoneId: 'UTC' });
  await f.rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await reloadFeed(f);
  const resize = async (width, height, scale) => {
    await f.rpc('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: false });
    await f.poll(() => f.evaluate(`innerWidth === ${width} && innerHeight === ${height} && devicePixelRatio === ${scale}`));
  };
  const focus = selector => f.evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);
  const focused = selector => f.evaluate(`document.activeElement.matches(${JSON.stringify(selector)})`);
  const current = () => f.evaluate("document.querySelector('.icon-rail [aria-current=page]').ariaLabel");
  const waitFrames = () => f.evaluate('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))');
  const measureDrawer = width => f.poll(() => f.evaluate(`document.querySelector('.workspace-sidebar').getBoundingClientRect().width === ${width}`));
  const dates = selector => f.evaluate(`Array.from(document.querySelectorAll(${JSON.stringify(selector)}), value => value.dateTime)`);
  await resize(1460, 960, 1);
  await f.poll(() => f.evaluate(`document.querySelector('${chart}')?.textContent.includes('UTC')`));
  await f.poll(() => f.evaluate(`getComputedStyle(document.querySelector('${chart} .feed-execution-data')).opacity === '1'`));
  await f.screenshot('pixel-navigation-rail.png');

  const railIcons = () => f.evaluate(`Array.from(document.querySelectorAll('.icon-rail button'), button => {
      const svg = button.querySelector('svg');
      const { width, height } = svg.getBoundingClientRect();
      return [button.ariaLabel, button.title, svg.dataset.pixelIcon ?? null, width, height];
    })`);
  const expectedRail = [
    ['项目', '项目', 'folder', 24, 24],
    ['信息流', '信息流', 'article', 24, 24],
    ['笔记', '笔记', 'note', 24, 24],
    ['画布', '画布', 'image', 24, 24],
    ['知识库', '知识库', 'book', 24, 24],
    ['设置', '设置', 'sliders', 24, 24],
  ];
  assert.deepEqual(await railIcons(), expectedRail);
  assert.equal(await current(), '信息流');
  await f.evaluate(`(() => {
    window.railCornerChanges = [];
    document.querySelector('.icon-rail').addEventListener('transitionrun', event => {
      if (event.propertyName === 'clip-path') window.railCornerChanges.push(event.target.ariaLabel);
    });
  })()`);
  await focus(rail('信息流'));
  const space = { key: ' ', code: 'Space', windowsVirtualKeyCode: 32 };
  await f.rpc('Input.dispatchKeyEvent', { ...space, type: 'keyDown', text: ' ' });
  assert.equal(await f.evaluate(`getComputedStyle(document.querySelector('${rail('信息流')} svg')).translate`), '0px 2px');
  await f.rpc('Input.dispatchKeyEvent', { ...space, type: 'keyUp' });
  await f.pressKey('Tab', 'Tab', 9);
  assert.equal(await focused(`${rail('笔记')}:focus-visible`), true);
  assert.equal(await current(), '信息流');
  await f.pressKey('Enter', 'Enter', 13);
  await f.poll(() => f.evaluate("window.railCornerChanges.filter(label => label === '笔记').length === 2"));
  assert.equal(await current(), '笔记');
  await f.pressKey('Enter', 'Enter', 13);
  await waitFrames();
  assert.deepEqual(await f.evaluate('window.railCornerChanges'), ['笔记', '笔记']);

  await t.test('PX-002 keeps two pixels between the pressed book and the selection corner', async () => {
    const book = rail('知识库');
    await f.click(book);
    await f.poll(() => f.evaluate(`getComputedStyle(document.querySelector('${book}'), '::after').clipPath
      .startsWith('polygon(0px 0px, 6px 0px, 6px 6px')`));
    await focus(book);
    await f.rpc('Input.dispatchKeyEvent', { ...space, type: 'keyDown', text: ' ' });
    try {
      const gap = await f.evaluate(`(() => {
        const button = document.querySelector('${book}');
        const bounds = button.getBoundingClientRect();
        const svg = button.querySelector('svg');
        const icon = svg.getBoundingClientRect();
        const corner = getComputedStyle(button, '::after');
        const stemRight = bounds.left + parseFloat(corner.left) + 2;
        const stemTop = bounds.bottom - parseFloat(corner.bottom) - parseFloat(corner.height);
        const canvas = document.createElement('canvas').getContext('2d');
        const paths = [...svg.querySelectorAll('path')].map(path => new Path2D(path.getAttribute('d')));
        const row = stemTop - 0.5 - icon.y;
        const inkInGap = [0.5, 1.5].some(offset => paths.some(path => canvas.isPointInPath(path, stemRight + offset - icon.x, row)));
        return { press: getComputedStyle(svg).translate, inkInGap };
      })()`);
      assert.deepEqual(gap, { press: '0px 2px', inkInGap: false });
    } finally {
      await f.rpc('Input.dispatchKeyEvent', { ...space, type: 'keyUp' });
    }
  });

  await f.click(rail('项目'));
  const projectIcon = svg => f.evaluate(`Array.from(document.querySelectorAll('${svg}'), element => {
    const { width, height } = element.getBoundingClientRect();
    return [element.dataset.pixelIcon, width, height];
  })`);
  assert.deepEqual(await projectIcon(`${projectCards} .project-icon > svg`), [['folder', 24, 24], ['folder', 24, 24]]);
  assert.deepEqual(await projectIcon('.sidebar-project-list svg'), [['folder-small', 14, 14], ['folder-small', 14, 14]]);
  await focus(projectCards);
  await f.pressKey('F10', 'F10', 121, 8);
  await f.poll(() => f.evaluate("document.querySelector('#project-operations-menu')?.contains(document.activeElement)"));
  await f.pressKey('Escape', 'Escape', 27);
  assert.equal(await focused(projectCards), true);

  const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
  const enterDown = () => f.rpc('Input.dispatchKeyEvent', { ...enter, type: 'keyDown', text: '\r' });
  const enterUp = () => f.rpc('Input.dispatchKeyEvent', { ...enter, type: 'keyUp' });
  const projectPress = (selector, icon) => f.evaluate(`(() => {
    const button = document.querySelector(${JSON.stringify(selector)});
    const { x, y, width, height } = button.getBoundingClientRect();
    return [x, y, width, height, getComputedStyle(button.querySelector(${JSON.stringify(icon)})).translate];
  })()`);
  await focus(projectMore);
  const moreRest = await projectPress(projectMore, 'svg');
  await enterDown();
  await f.poll(() => f.evaluate("document.querySelector('#project-operations-menu')?.contains(document.activeElement)"));
  assert.deepEqual(await projectPress(projectMore, 'svg'), [...moreRest.slice(0, 4), '0px 2px']);
  await enterUp();
  await f.poll(async () => (await projectPress(projectMore, 'svg'))[4] === moreRest[4]);
  await f.pressKey('Escape', 'Escape', 27);
  assert.equal(await focused(projectMore), true);

  await focus(projectCards);
  const cardRest = await f.poll(async () => {
    const before = await projectPress(projectCards, '.project-icon svg');
    await waitFrames();
    const after = await projectPress(projectCards, '.project-icon svg');
    return after.every((value, index) => value === before[index]) && after;
  });
  const pendingOpen = f.hold(command => command.type === 'snapshot' && command.projectId && !command.background, { before: true });
  await enterDown();
  const { projectId } = await pendingOpen.arrived;
  assert.deepEqual(await projectPress(projectCards, '.project-icon svg'), [...cardRest.slice(0, 4), '0px 2px']);
  await enterUp();
  pendingOpen.release();
  await f.poll(() => f.evaluate("!!document.querySelector('.session-workbench')"));
  assert.deepEqual(projectOpens, [projectId]);

  for (const name of projects) {
    await f.click('#sidebar-project-list button', name);
    await f.poll(() => f.evaluate(`!!document.querySelector('.session-workbench')
      && document.querySelector('#sidebar-project-list [aria-current=page]:enabled .sidebar-project-name')?.textContent === ${JSON.stringify(name)}`));
    const activeProject = await f.evaluate(`(() => {
      const active = document.querySelector('#sidebar-project-list [aria-current=page]');
      return [active.querySelector('.sidebar-project-name').title, getComputedStyle(active, '::before').visibility];
    })()`);
    assert.deepEqual(activeProject, [name, 'visible']);
  }
  await f.click(rail('项目'));
  await f.poll(() => f.evaluate(`document.querySelectorAll('${projectCards}').length === 2`));
  await f.screenshot('pixel-navigation-projects-100.png');

  const frame = () => f.evaluate(`Array.from(document.querySelectorAll('${drawer} svg'), svg => {
    const bounds = svg.getBoundingClientRect();
    return [svg.dataset.pixelIcon, bounds.width, bounds.height, getComputedStyle(svg).opacity];
  })`);
  await measureDrawer(220);
  assert.deepEqual(await frame(), [['drawer', 16, 16, '1'], ['drawer-open', 16, 16, '0']]);
  await focus(drawer);
  await f.pressKey('Enter', 'Enter', 13);
  await measureDrawer(32);
  assert.deepEqual(await frame(), [['drawer', 16, 16, '0'], ['drawer-open', 16, 16, '1']]);
  await f.click(drawer);
  await measureDrawer(220);

  await f.click(rail('信息流'));
  await f.poll(() => f.evaluate(`document.querySelector('${day(2)}')?.matches('[aria-current=date]')`));
  await resize(1280, 800, 1);
  await measureDrawer(220);
  assert.deepEqual(await railIcons(), expectedRail);
  await f.screenshot('pixel-navigation-1280.png');
  await resize(1150, 800, 1.25);
  await measureDrawer(180);
  assert.deepEqual(await railIcons(), expectedRail);

  const midnight = Date.parse('2026-03-11T00:00:00Z');
  t.mock.timers.setTime(midnight);
  await f.evaluate(`(() => {
    window.feedCornerTransitions = [];
    document.querySelector('${chart}').addEventListener('transitionrun', event => {
      if (event.propertyName === 'opacity' && event.target.matches('.feed-execution-weekday')) {
        window.feedCornerTransitions.push(event.pseudoElement);
      }
    });
    window.Date = class extends Date {
      constructor(...args) { super(...(args.length ? args : [${midnight}])); }
      static now() { return ${midnight}; }
    };
    window.dispatchEvent(new Event('focus'));
  })()`);
  await f.poll(() => f.evaluate(`document.querySelector('${day(3)}')?.matches('[aria-current=date]')`));
  await waitFrames();
  assert.deepEqual(await f.evaluate('window.feedCornerTransitions'), [], 'the new current date settles directly at midnight');

  const monday = await f.evaluate(`(() => {
    const { x, y, width, height } = document.querySelector('${day(1)}').getBoundingClientRect();
    return { x: x + width / 2, y: y + height / 2 };
  })()`);
  await f.rpc('Input.dispatchMouseEvent', { type: 'mouseMoved', ...monday });
  await f.poll(async () => (await dates(readings))[0] === '2026-03-09');
  const corners = weekday => f.evaluate(`['::before', '::after'].map(pseudo => {
    const style = getComputedStyle(document.querySelector('${day(weekday)} .feed-execution-weekday'), pseudo);
    return [style.width, style.height, style.opacity];
  })`);
  assert.deepEqual(await corners(3), [['2px', '2px', '1'], ['2px', '2px', '1']]);
  assert.deepEqual(await corners(1), [['2px', '2px', '0'], ['2px', '2px', '0']]);
  await focus(day(3));
  await f.pressKey('ArrowLeft', 'ArrowLeft', 37);
  assert.equal(await focused(`${day(2)}[aria-current=date]:focus-visible`), true);
  assert.deepEqual(await dates(readings), ['2026-03-10', '2026-03-03']);
  await f.poll(() => f.evaluate('window.feedCornerTransitions.length >= 2'));
  assert.deepEqual(await f.evaluate('window.feedCornerTransitions.sort()'), ['::after', '::before']);
  await f.screenshot('pixel-navigation-feed-180-125.png');
  await f.pressKey('Enter', 'Enter', 13);
  await f.poll(() => f.evaluate(`document.querySelector('${details}')?.open`));
  assert.deepEqual(await dates(`${details} h3 time`), ['2026-03-10', '2026-03-03']);
  await f.pressKey('Escape', 'Escape', 27);
  await f.poll(() => focused(day(2)));
  await f.click(day(1));
  await f.poll(() => f.evaluate(`document.querySelector('${details}')?.open`));
  assert.deepEqual(await dates(`${details} h3 time`), ['2026-03-09', '2026-03-02']);
  await f.pressKey('Escape', 'Escape', 27);
  await f.poll(() => focused(day(1)));

  await resize(1100, 720, 1.25);
  await f.poll(() => f.evaluate("!!document.querySelector('.app-shell-compact')"));
  await f.click(rail('设置'));
  await t.test('PX-002 applies each navigation palette on the theme change frame', async () => {
    const settings = rail('设置');
    await f.poll(() => f.evaluate(`!document.querySelector('${settings}').getAnimations().length`));
    for (const theme of ['violet', 'dark', 'light']) {
      await f.evaluate(`window.navigationPalette = new Promise(resolve => {
        const root = document.documentElement;
        const observer = new MutationObserver(() => {
          if (root.dataset.theme !== ${JSON.stringify(theme)}) return;
          observer.disconnect();
          const selected = getComputedStyle(document.querySelector('${settings}'));
          const inactive = getComputedStyle(document.querySelector('${rail('项目')}'));
          const sample = document.body.appendChild(document.createElement('span'));
          const tone = name => {
            sample.style.color = 'var(--theme-' + name + ')';
            return getComputedStyle(sample).color;
          };
          resolve({ actual: [selected.color, selected.backgroundColor, inactive.color],
            expected: [tone('accent'), tone('accent-bg'), tone('muted')] });
          sample.remove();
        });
        observer.observe(root, { attributes: true, attributeFilter: ['data-theme'] });
      }); true`);
      if (theme === 'dark') {
        await focus('.theme-choice input[value=violet]');
        await f.pressKey('ArrowLeft', 'ArrowLeft', 37);
      } else {
        await f.click(`.theme-choice:has(input[value=${theme}])`);
      }
      const palette = await f.evaluate('window.navigationPalette');
      assert.deepEqual(palette.actual, palette.expected, theme);
    }
  });
  await f.click('.theme-choice:has(input[value=dark])');
  await f.poll(() => f.evaluate("document.documentElement.dataset.theme === 'dark'"));
  await f.click(rail('信息流'));
  await f.poll(() => f.evaluate(`document.querySelector('${day(1)}')?.matches('[aria-current=date]')`));
  assert.deepEqual(await dates(readings), ['2026-03-09', '2026-03-02']);
  await measureDrawer(32);
  await f.rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await focus(drawer);
  await f.pressKey(' ', 'Space', 32);
  await measureDrawer(180);
  assert.deepEqual(await frame(), [['drawer', 16, 16, '1'], ['drawer-open', 16, 16, '0']]);
  await f.screenshot('pixel-navigation-compact-125-dark.png');
  await focus(day(1));
  await f.pressKey('Escape', 'Escape', 27);
  await measureDrawer(32);
  assert.equal(await focused(drawer), true);
});
