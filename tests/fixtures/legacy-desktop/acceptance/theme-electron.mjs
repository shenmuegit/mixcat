import test from 'node:test';
import assert from 'node:assert/strict';
import { projectDirectory } from '../src/core/paths.ts';
import { imagePixel, openCanvasFixture } from './canvas-electron-fixture.mjs';
import { openFeedFixture, createCollection, openCollection } from './feed-electron-fixture.mjs';

async function key(f, name, code) {
  for (const type of ['keyDown', 'keyUp']) await f.rpc('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: code });
}

const themeChoices = '.theme-picker input[type=radio]';
const chosenTheme = '.theme-picker input:checked';
const themeLabels = ['浅色', '暗色 · 石墨灰', '紫蓝 · 霓光'];

async function chooseTheme(f, theme) {
  const choices = await f.evaluate(`[...document.querySelectorAll(${JSON.stringify(themeChoices)})].map(radio=>({value:radio.value,checked:radio.checked}))`);
  const current = choices.findIndex(choice => choice.checked);
  const next = choices.findIndex(choice => choice.value === theme);
  assert(current >= 0 && next >= 0, 'all three themes are available as a single radio group');
  await f.evaluate(`document.querySelector(${JSON.stringify(chosenTheme)}).focus()`);
  const direction = next > current ? ['ArrowRight', 39] : ['ArrowLeft', 37];
  for (let step = 0; step < Math.abs(next - current); step++) await key(f, ...direction);
  await f.poll(() => f.evaluate(`document.documentElement?.dataset.theme===${JSON.stringify(theme)}`));
  await f.evaluate('Promise.all(document.getAnimations().filter(a=>a.effect?.getComputedTiming().iterations!==Infinity).map(a=>a.finished.catch(()=>{}))).then(()=>true)');
}

async function drawingPixel(f, point) {
  // Full-frame capture avoids offscreen clipping artifacts.
  const { data } = await f.rpc('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  return imagePixel(f, data, point);
}

test('violet theme is selected by keyboard and remembered by a new Electron process', { timeout: 120000 }, async t => {
  let f = await openCanvasFixture(t);
  const directory = f.fixture;
  try {
    await f.click('.icon-rail [aria-label="设置"]');
    await f.evaluate('localStorage.setItem("mixcat.canvas.theme","light")');
    await chooseTheme(f, 'violet');
    await f.poll(() => f.evaluate('localStorage.getItem("mixcat.theme")==="violet"'));
    await f.close(); f = await openCanvasFixture(t, directory);
    await f.poll(() => f.evaluate('document.documentElement?.dataset.theme==="violet"'));
    await f.click('.icon-rail [aria-label="设置"]');
    assert.equal(await f.evaluate('document.querySelector(".theme-picker input:checked").value'), 'violet');
    assert.equal(await f.evaluate('localStorage.getItem("mixcat.canvas.theme")'), 'light');
    for (const style of await settingsContrast(f)) assert(style.contrast >= 4.5, JSON.stringify(style));
    await f.screenshot('theme-violet-settings.png');
    await f.click('.icon-rail [aria-label="画布"]'); await f.click('[aria-label="新建画布"]');
    await f.poll(() => f.evaluate('!!document.querySelector(".excalidraw .App-toolbar")'));
    assert.equal(await f.evaluate('!!document.querySelector(".excalidraw.theme--dark")'), true, 'canvas follows the violet app theme despite a legacy light preference');
    assert.equal(await f.evaluate('getComputedStyle(document.querySelector(".excalidraw")).fontSize'), '16px');
    await f.click('.excalidraw .App-menu_top__left button');
    assert.equal(await f.evaluate('!!document.querySelector(".excalidraw .RadioGroup__choice[title^=深色模式]")'), false, 'appearance is controlled by the app settings');
    await key(f, 'Escape', 27);
    await f.poll(() => f.evaluate('!!document.querySelector(".excalidraw.theme--dark")'));
    assert.equal(await f.evaluate('document.documentElement.dataset.theme'), 'violet');
    assert.equal(await f.evaluate('localStorage.getItem("mixcat.theme")'), 'violet');
  } finally { await f.close(); }
});

test('an older reply for the same theme cannot surface an error after a newer choice', { timeout: 120000 }, async t => {
  const pending = [];
  let hold = false;
  const f = await openCanvasFixture(t, undefined, {
    setTheme(theme) {
      if (hold) return new Promise((resolve, reject) => pending.push({ theme, resolve, reject }));
    },
  });
  await f.click('.icon-rail [aria-label="设置"]');
  await f.evaluate(`document.querySelector(${JSON.stringify(chosenTheme)}).focus()`);
  hold = true;
  await key(f, 'ArrowRight', 39);
  await key(f, 'ArrowRight', 39);
  await key(f, 'ArrowLeft', 37);
  await f.poll(() => pending.length === 3);
  assert.deepEqual(pending.map(turn => turn.theme), ['dark', 'violet', 'dark']);
  pending[0].reject(new Error('The first dark selection failed'));
  pending[1].resolve();
  pending[2].resolve();
  await f.poll(() => f.evaluate('localStorage.getItem("mixcat.theme")==="dark"'));
  assert.equal(await f.evaluate('!!document.querySelector(".appearance-settings [role=alert]")'), false);
});

test('mounted canvas follows all app themes without changing artwork or viewport', { timeout: 120000 }, async t => {
  const f = await openCanvasFixture(t);
  const created = f.store.command({ operation: 'create', requestId: 'theme-canvas', name: '主题画布' }).canvas;
  f.store.command({ operation: 'save', id: created.id, requestId: 'theme-content', expectedRevision: created.revision, scene: {
    elements: [{ id: 'theme-rectangle', type: 'rectangle', x: 120, y: 100, width: 180, height: 100, strokeColor: '#1971c2', backgroundColor: '#a5d8ff', fillStyle: 'solid', roughness: 0 }],
    appState: { viewBackgroundColor: '#fff4e6', scrollX: 70, scrollY: -20, zoom: { value: 1.25 } }, files: {},
  } });
  const grid = f.store.command({ operation: 'create', requestId: 'grid-canvas', name: '网格画布' }).canvas;
  f.store.command({ operation: 'save', id: grid.id, requestId: 'grid-content', expectedRevision: grid.revision, scene: { elements: [], appState: { viewBackgroundColor: 'transparent', gridModeEnabled: true }, files: {} } });
  await f.poll(() => f.evaluate('!!document.querySelector(".icon-rail")'));
  await f.evaluate(`localStorage.setItem('mixcat.canvas.theme','system');localStorage.setItem('mixcat.canvas.selected',${JSON.stringify(created.id)})`);
  await f.click('.icon-rail [aria-label="画布"]');
  await f.poll(() => f.evaluate('!!document.querySelector(".excalidraw .App-toolbar")'));
  const content = () => {
    const { elements, appState, files } = f.store.command({ operation: 'read', id: created.id }).canvas.scene;
    return { elements, files, background: appState.viewBackgroundColor, scrollX: appState.scrollX, scrollY: appState.scrollY, zoom: appState.zoom };
  };
  const variants = [];
  for (const width of [1460, 1100]) {
    await f.rpc('Emulation.setDeviceMetricsOverride', { width, height: 960, deviceScaleFactor: 1, mobile: false });
    for (const [theme, expected, menuExpected] of [['light', 'rgb(255, 255, 255)', 'rgb(250, 250, 250)'], ['dark', 'rgb(25, 25, 27)', 'rgb(20, 20, 21)'], ['violet', 'rgb(33, 27, 70)', 'rgb(33, 27, 70)']]) {
      await f.click('.icon-rail [aria-label="设置"]'); await f.poll(() => !f.dirty(), 300);
      const before = content();
      await chooseTheme(f, theme); await f.click('.icon-rail [aria-label="画布"]');
      await f.poll(() => f.evaluate(`document.querySelector('.excalidraw')?.classList.contains('theme--dark')===${theme !== 'light'}`));
      await f.click('.excalidraw button[aria-label="选择"]'); await f.click('.excalidraw button[aria-label="矩形"]');
      await f.poll(() => !f.dirty(), 300);
      await f.poll(() => f.evaluate('document.querySelector("canvas.excalidraw__canvas.static")?.width>0'));
      const bounds = await f.evaluate('document.querySelector(".canvas-workspace").getBoundingClientRect().toJSON()');
      const backgroundPixel = await drawingPixel(f, { x: bounds.right - 24, y: bounds.bottom - 110 });
      assert.deepEqual(backgroundPixel, [...menuExpected.match(/\d+/g).map(Number), 255], `${theme}/${width}: actual drawing background follows the host surface`);
      const viewport = content();
      const foregroundPixel = await drawingPixel(f, { x: bounds.x + (210 + viewport.scrollX) * viewport.zoom.value, y: bounds.y + (150 + viewport.scrollY) * viewport.zoom.value });
      assert.deepEqual(foregroundPixel, theme === 'light' ? [165, 216, 255, 255] : [21, 65, 98, 255], `${theme}/${width}: native foreground fills remain visible`);
      const selectors = ['.excalidraw .App-toolbar'];
      if (width === 1460) {
        await f.poll(() => f.evaluate('!!document.querySelector(".excalidraw .App-menu__left")'));
        selectors.push('.excalidraw .App-menu__left');
      }
      const surfaces = await hostContrast(f, selectors);
      for (const style of surfaces) { assert.equal(style.background, expected); assert(style.contrast >= 4.5, JSON.stringify(style)); }
      assert(surfaces[0].mutedContrast >= 4.5, JSON.stringify(surfaces[0]));
      assert(surfaces[0].focusContrast >= 3, JSON.stringify(surfaces[0]));
      if (width === 1460) { const [slider] = await hostContrast(f, ['.excalidraw .range-input']); assert(slider.thumbContrast >= 3, JSON.stringify(slider)); }
      await f.poll(() => f.evaluate('!!document.querySelector(".excalidraw .reset-zoom-button")'));
      const [footer] = await hostContrast(f, ['.excalidraw .reset-zoom-button']); assert(footer.contrast >= 4.5, JSON.stringify(footer));
      await f.click('.excalidraw .App-menu_top__left button');
      assert.equal(await f.evaluate('!!document.querySelector(".excalidraw .RadioGroup__choice[title^=深色模式]")'), false);
      const [menu] = await hostContrast(f, ['.excalidraw [role=menu]']);
      assert.equal(menu.background, menuExpected); assert(menu.contrast >= 4.5, JSON.stringify(menu));
      let modal;
      if (width === 1460) {
        await f.click('.excalidraw [role=menuitem]', '导出图片');
        await f.poll(() => f.evaluate('!!document.querySelector(".excalidraw .Modal__content")'));
        [modal] = await hostContrast(f, ['.excalidraw .Modal__content']);
        assert.equal(modal.background, expected); assert(modal.contrast >= 4.5, JSON.stringify(modal));
        await f.click('.excalidraw .Modal input[type="text"]');
      }
      await key(f, 'Escape', 27);
      await f.click('.excalidraw button[aria-label="素材库"]');
      await f.poll(() => f.evaluate('!!document.querySelector(".excalidraw .sidebar")'));
      const [library] = await hostContrast(f, ['.excalidraw .sidebar']);
      assert.equal(library.background, expected); assert(library.contrast >= 4.5, JSON.stringify(library));
      const [hint] = await hostContrast(f, ['.excalidraw .library-menu-items__no-items__hint']); assert(hint.contrast >= 4.5, JSON.stringify(hint));
      await f.screenshot(`canvas-theme-${theme}-${width}.png`);
      await f.click('.excalidraw .sidebar__close');
      await f.click('.icon-rail [aria-label="设置"]'); await f.poll(() => !f.dirty(), 300);
      assert.deepEqual(content(), before, `${theme}/${width}: host appearance must preserve the scene and viewport`);
      variants.push({ theme, width, backgroundPixel, foregroundPixel, surfaces, menu, library, hint, footer, modal });
    }
  }
  await f.click('.icon-rail [aria-label="画布"]');
  async function setCanvasDrawer(expanded) {
    const toggle = `.app-shell-compact .workspace-sidebar-toggle[aria-expanded=${!expanded}]`;
    if (await f.evaluate(`!!document.querySelector(${JSON.stringify(toggle)})`)) await f.click(toggle);
  }
  await setCanvasDrawer(true);
  await f.click('.canvas-item-open', '网格画布');
  await f.poll(() => f.evaluate('document.querySelector(".canvas-item-open[aria-current=page]")?.textContent.includes("网格画布")'));
  await setCanvasDrawer(false);
  await f.poll(() => f.evaluate(`(()=>{const c=document.querySelector('canvas.excalidraw__canvas.static');if(!c?.width)return false;const pixels=c.getContext('2d').getImageData(0,0,c.width,c.height).data;for(let i=3;i<pixels.length;i+=4)if(pixels[i])return true;return false})()`), 300);
  await f.poll(() => !f.dirty(), 300);
  const gridScene = f.store.command({ operation: 'read', id: grid.id }).canvas.scene;
  assert.equal(gridScene.appState.viewBackgroundColor, 'transparent'); assert.equal(gridScene.appState.gridModeEnabled, true); assert.equal(gridScene.elements.length, 0);
  for (const label of ['新建画布', '主题画布']) {
    const previousId = await f.evaluate('localStorage.getItem("mixcat.canvas.selected")');
    await f.evaluate('window.previousThemeCanvas=document.querySelector("canvas.excalidraw__canvas.static")');
    await setCanvasDrawer(true);
    if (label === '新建画布') await f.click('[aria-label="新建画布"]'); else await f.click('.canvas-item-open', label);
    await setCanvasDrawer(false);
    await f.poll(() => f.evaluate(label === '新建画布' ? `localStorage.getItem('mixcat.canvas.selected')!==${JSON.stringify(previousId)}` : `localStorage.getItem('mixcat.canvas.selected')===${JSON.stringify(created.id)}`));
    await f.poll(() => f.evaluate('document.querySelector("canvas.excalidraw__canvas.static")?.width>0&&document.querySelector("canvas.excalidraw__canvas.static")!==window.previousThemeCanvas'));
    const activeId = await f.evaluate('localStorage.getItem("mixcat.canvas.selected")');
    await f.poll(() => f.store.command({ operation: 'read', id: activeId }).canvas.revision > 1 && !f.dirty(), 300);
    await f.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    await f.poll(async () => {
      const r = await f.evaluate('document.querySelector(".canvas-workspace").getBoundingClientRect().toJSON()');
      return (await drawingPixel(f, { x: r.right - 24, y: r.bottom - 110 })).join() === '33,27,70,255';
    }, 300);
  }
  await f.evaluate('delete window.previousThemeCanvas');
  console.log(JSON.stringify({ fixture: f.fixture, canvasThemeVariants: variants }));
});

async function hostContrast(f, selectors) {
  return f.evaluate(`(()=>{
    const normalized=document.createElement('span').style;
    const rgb=value=>{normalized.color=value;return normalized.color.match(/[\\d.]+/g).slice(0,3).map(Number)};
    const luminance=channels=>channels.map(v=>v/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4).reduce((sum,v,i)=>sum+v*[.2126,.7152,.0722][i],0);
    return ${JSON.stringify(selectors)}.map(selector=>{
      const e=document.querySelector(selector);if(!e)throw Error('Missing contrast target: '+selector);const s=getComputedStyle(e);let b=e;
      while(b&&getComputedStyle(b).backgroundColor==='rgba(0, 0, 0, 0)')b=b.parentElement;
      const background=getComputedStyle(b||document.documentElement).backgroundColor,c=luminance(rgb(background));
      const contrast=color=>{const a=luminance(rgb(color));return(Math.max(a,c)+.05)/(Math.min(a,c)+.05)};
      return {selector,background,contrast:contrast(s.color),
        ...(e.matches('.App-toolbar')?{mutedContrast:contrast(s.getPropertyValue('--color-gray-50')),focusContrast:contrast(s.getPropertyValue('--color-primary-darkest'))}:{}),
        ...(e.matches('.range-input')?{thumbContrast:contrast(s.getPropertyValue('--color-slider-thumb'))}:{}),
        ...(e.matches('input,select,textarea,.feed-message-form')&&parseFloat(s.borderTopWidth)>0?{border:s.borderTopColor,borderContrast:contrast(s.borderTopColor)}:{}),
        ...(e.matches('input[placeholder],textarea[placeholder]')?{placeholderContrast:contrast(getComputedStyle(e,'::placeholder').color)}:{})};
    });
  })()`);
}

async function settingsContrast(f) {
  const styles = await hostContrast(f, ['.window-titlebar', '.settings-page', '.workspace-sidebar', '.icon-rail', '.theme-choice:has(input:checked)']);
  await f.click('.settings-navigation button', 'Codex 账号');
  styles.push(...await hostContrast(f, ['.account-settings:not([hidden]) .account-access-login']));
  await f.click('.settings-navigation button', '外观');
  return styles;
}

for (const theme of ['light', 'dark', 'violet']) test(`${theme} feed composer shows a visible focus boundary`, { timeout: 120000 }, async t => {
  const f = await openFeedFixture(t);
  if (theme !== 'light') { await f.click('.icon-rail [aria-label="设置"]'); await chooseTheme(f, theme); await f.click('.icon-rail [aria-label="信息流"]'); }
  await createCollection(f, '焦点资料'); await openCollection(f, '焦点资料');
  assert.equal(await f.evaluate('document.documentElement.dataset.theme'), theme);
  await f.click('.feed-collection>header h2');
  const [before] = await hostContrast(f, ['.feed-message-form']);
  await f.click('.feed-message-form textarea');
  const [focused] = await hostContrast(f, ['.feed-message-form']);
  assert.notEqual(focused.border, before.border, 'focusing the composer changes its visible boundary');
  assert(focused.borderContrast >= 3, JSON.stringify(focused));
});

test('feed collection context menu remains inside a narrow desktop at the right edge', { timeout: 60000 }, async t => {
  const f = await openFeedFixture(t);
  await createCollection(f, '右键菜单验收');
  await openCollection(f, '右键菜单验收');
  await f.rpc('Emulation.setDeviceMetricsOverride', { width: 1100, height: 720, deviceScaleFactor: 1.25, mobile: false });
  await f.poll(() => f.evaluate("!!document.querySelector('.sidebar-feed-item')"));
  await f.evaluate(`document.querySelector('.sidebar-feed-item').dispatchEvent(new MouseEvent('contextmenu', {
    bubbles: true, clientX: innerWidth - 2, clientY: 120,
  }))`);
  const menu = await f.poll(() => f.evaluate(`(() => {
    const bounds = document.querySelector('[aria-label="信息流操作"]')?.getBoundingClientRect();
    return bounds && { right: bounds.right, viewport: innerWidth, width: bounds.width };
  })()`));
  assert(menu.right <= menu.viewport, JSON.stringify(menu));
  assert.equal(menu.width, 180);
});

for (const theme of ['dark', 'violet']) test(`${theme} choice follows the applied theme after a storage failure and can be saved again`, { timeout: 120000 }, async t => {
  const f = await openCanvasFixture(t);
  await f.click('.icon-rail [aria-label="设置"]');
  await f.evaluate(`(()=>{window.restoreThemeStorage=Storage.prototype.setItem;Storage.prototype.setItem=function(key,value){if(key==='mixcat.theme')throw new DOMException('Quota exceeded','QuotaExceededError');return window.restoreThemeStorage.call(this,key,value);};})()`);
  await chooseTheme(f, theme);
  await f.poll(() => f.evaluate('!!document.querySelector(".appearance-settings [role=alert]")'));
  assert.equal(await f.evaluate('document.documentElement.dataset.theme'), theme);
  await f.click('.icon-rail [aria-label="项目"]'); await f.click('.icon-rail [aria-label="设置"]');
  assert.equal(await f.evaluate('document.querySelector(".theme-picker input:checked").value'), theme);
  await f.evaluate('Storage.prototype.setItem=window.restoreThemeStorage');
  await chooseTheme(f, 'light');
  await f.poll(() => f.evaluate('localStorage.getItem("mixcat.theme")==="light"'));
  await chooseTheme(f, theme);
  await f.poll(() => f.evaluate(`localStorage.getItem("mixcat.theme")===${JSON.stringify(theme)}`));
  await f.rpc('Page.reload');
  await f.poll(() => f.evaluate(`document.documentElement?.dataset.theme===${JSON.stringify(theme)}`));
  await f.click('.icon-rail [aria-label="设置"]');
  assert.equal(await f.evaluate('document.querySelector(".theme-picker input:checked").value'), theme);
  console.log(JSON.stringify({ fixture: f.fixture, storageFailureRecovered: true }));
});

test('workspace sidebar is distinct from the icon rail in all host themes and widths', { timeout: 120000 }, async t => {
  const f = await openCanvasFixture(t);
  for (const theme of ['dark', 'light', 'violet']) {
    await f.click('.icon-rail [aria-label="设置"]'); await chooseTheme(f, theme);
    for (const width of [1460, 1100]) {
      await f.rpc('Emulation.setDeviceMetricsOverride', { width, height: 960, deviceScaleFactor: 1, mobile: false });
      for (const label of ['项目', '信息流', '笔记', '画布', '知识库', '设置']) {
        await f.click(`.icon-rail [aria-label="${label}"]`);
        const corner = await f.evaluate(`(()=>{
          const e=document.querySelector('.app-content'),r=e.getBoundingClientRect(),s=getComputedStyle(e);
          const bg=selector=>getComputedStyle(document.querySelector(selector)).backgroundColor;
          const navigation=['.window-titlebar','.workspace-shell','.app-shell','.icon-rail'].map(selector=>{const style=getComputedStyle(document.querySelector(selector));return {selector,background:style.backgroundColor,image:style.backgroundImage}});
          const sidebar=document.querySelector('.workspace-sidebar'),ss=getComputedStyle(sidebar),sr=sidebar.getBoundingClientRect();
          return {navigation,frame:bg('.workspace-shell'),outer:bg('.app-shell'),rail:bg('.icon-rail'),sidebar:ss.backgroundColor,sidebarImage:ss.backgroundImage,sidebarDisplay:ss.display,
            sidebarLeft:ss.borderTopLeftRadius,sidebarRight:ss.borderTopRightRadius,sidebarClipped:!sidebar.contains(document.elementFromPoint(sr.x+1,sr.y+1)),left:s.borderTopLeftRadius,right:s.borderTopRightRadius,
            leftClipped:!e.contains(document.elementFromPoint(r.x+1,r.y+1)),rightClipped:!e.contains(document.elementFromPoint(r.right-1,r.y+1)),inside:e.contains(document.elementFromPoint(r.x+13,r.y+13))};
        })()`);
        assert.equal(corner.frame, corner.rail, `${theme}/${width}/${label}: content corner reveals the surrounding frame color`);
        assert.equal(corner.outer, corner.rail, `${theme}/${width}/${label}: sidebar corners reveal the same outer frame`);
        if (label === '设置') assert.equal(corner.sidebarDisplay, 'none');
        else {
          assert.notEqual(corner.sidebar, corner.rail, `${theme}/${width}/${label}: list sidebar is a separate surface from the icon rail`);
          const channels = color => color.match(/\d+/g).slice(0, 3).map(Number);
          const rail = channels(corner.rail), sidebar = channels(corner.sidebar);
          assert(Math.max(...sidebar.map((value, index) => Math.abs(value - rail[index]))) >= 8, `${theme}/${width}/${label}: surface difference is visible`);
          assert.equal(corner.sidebarImage, 'none');
          assert.equal(corner.sidebarLeft, '12px'); assert.equal(corner.sidebarRight, '12px'); assert(corner.sidebarClipped);
        }
        for (const surface of corner.navigation) {
          assert.equal(surface.background, corner.rail, `${theme}/${width}/${label}/${surface.selector}: navigation has one continuous background`);
          assert.equal(surface.image, 'none', `${theme}/${width}/${label}/${surface.selector}: navigation has no separate bright band or wash`);
        }
        assert.equal(corner.left, '12px'); assert.equal(corner.right, '12px');
        assert(corner.leftClipped && corner.rightClipped && corner.inside, `${theme}/${width}/${label}: rounded clipping stays visible`);
        for (const style of await hostContrast(f, ['.workspace-sidebar', '.icon-rail'])) assert(style.contrast >= 4.5, JSON.stringify(style));
      }
      await f.screenshot(`corners-${theme}-${width}.png`);
    }
  }
  console.log(JSON.stringify({ fixture: f.fixture, sidebarVariants: 36 }));
});

for (const theme of ['light', 'dark', 'violet']) test(`BoardUI project theme keeps ${theme} layers and keyboard controls legible`, { timeout: 120000 }, async t => {
  const f = await openFeedFixture(t, {
    nativeFactory() { assert.fail('Changing appearance must not start a native model'); },
    async prepare(engine, fixture) {
      await engine.command({ type: 'create_project', root: projectDirectory(fixture, 'regression'), name: '回归验收' });
      const { project } = (await engine.command({ type: 'create_project', root: projectDirectory(fixture, 'release'), name: '版本发布' })).snapshot.selected;
      const update = input => engine.command({ type: 'update_project_item', projectId: project.id, input: { request_id: crypto.randomUUID(), ...input } });
      const { item } = (await update({ operation: 'create', kind: 'issue', title: '发布前核对权限' })).projectItem;
      await update({ operation: 'edit', id: item.id, expected_revision: item.revision, status: 'blocked' });
    },
  });
  await f.click('.icon-rail [aria-label="设置"]');
  await chooseTheme(f, theme);
  await f.click('.icon-rail [aria-label="项目"]');

  const menu = '[role="menu"][aria-label="项目操作"]';
  const opener = '[aria-label="更多项目操作 · 版本发布"]';
  await f.click(opener);
  await f.poll(() => f.evaluate(`!!document.querySelector(${JSON.stringify(menu)})`));
  await f.evaluate('Promise.all(document.getAnimations().filter(animation=>animation.effect?.getComputedTiming().iterations!==Infinity).map(animation=>animation.finished.catch(()=>{}))).then(()=>true)');
  await f.screenshot(`boardui-theme-${theme}-projects.png`);
  const surfaces = await f.evaluate(`(() => {
    const style = selector => getComputedStyle(document.querySelector(selector));
    const separator = style('#sidebar-project-list > li + li');
    const overlay = style(${JSON.stringify(menu)});
    return {
      backgrounds: ['.icon-rail', '.workspace-sidebar', '.app-content'].map(selector => style(selector).backgroundColor),
      separator: [separator.borderBlockStartWidth, separator.borderBlockStartStyle],
      menuRadius: overlay.borderRadius, menuShadow: overlay.boxShadow,
    };
  })()`);
  if (theme === 'light') assert.deepEqual(surfaces.backgrounds, ['rgb(243, 243, 245)', 'rgb(255, 255, 255)', 'rgb(250, 250, 250)']);
  assert.equal(new Set(surfaces.backgrounds).size, 3, 'the frame, sidebar and content each have a distinct surface');
  assert.deepEqual(surfaces.separator, ['1px', 'solid']);
  assert.notEqual(surfaces.menuShadow, 'none');
  const [dangerMenuItem] = await hostContrast(f, [`${menu} .danger-button`]);
  assert(dangerMenuItem.contrast >= 4.5, JSON.stringify(dangerMenuItem));
  await key(f, 'Escape', 27);
  await f.poll(() => f.evaluate(`!document.querySelector(${JSON.stringify(menu)}) && document.activeElement.matches(${JSON.stringify(opener)})`));

  await f.click(opener);
  await f.click(`${menu} button`, '重命名');
  const rename = 'dialog[aria-label="重命名项目"]';
  const renameAction = `${rename} .button.primary`;
  const renameRadii = await f.evaluate(`['${rename}', '${rename} input'].map(selector=>getComputedStyle(document.querySelector(selector)).borderRadius)`);
  assert.deepEqual(renameRadii, ['10px', '6px']);
  assert.equal(surfaces.menuRadius, '12px');
  const [enabled] = await hostContrast(f, [renameAction]);
  await f.fill(`${rename} input`, '');
  assert.equal(await f.evaluate(`document.querySelector('${renameAction}').disabled`), true);
  await f.evaluate(`Promise.all(document.querySelector('${renameAction}').getAnimations().map(animation=>animation.finished.catch(()=>{}))).then(()=>true)`);
  const [disabled] = await hostContrast(f, [renameAction]);
  assert.notEqual(disabled.background, enabled.background);
  assert(disabled.contrast >= 4.5, JSON.stringify(disabled));
  await f.click(`${rename} button`, '取消');

  await f.click(opener);
  await f.click(`${menu} button`, '删除项目');
  const deletion = 'dialog[aria-label="删除项目"]';
  const [dangerAction] = await hostContrast(f, [`${deletion} .button.primary`]);
  assert.equal(await f.evaluate(`getComputedStyle(document.querySelector('${deletion}')).borderRadius`), '10px');
  assert.notEqual(dangerAction.background, enabled.background, 'the destructive confirmation is visually distinct from the ordinary primary action');
  assert(dangerAction.contrast >= 4.5, JSON.stringify(dangerAction));
  await f.click(`${deletion} button`, '取消');

  await f.click('.project-card', '版本发布');
  await f.poll(() => f.evaluate('document.querySelector("#sidebar-project-list [aria-current=page]")?.textContent === "版本发布"'));
  await f.rpc('Emulation.setDeviceMetricsOverride', { width: 1100, height: 820, deviceScaleFactor: 1.25, mobile: false });
  await f.click('.project-view-nav button', 'Issue');
  await f.poll(() => f.evaluate('document.querySelector(".issue-status")?.textContent === "阻塞"'));
  const [warning] = await hostContrast(f, ['.issue-status']);
  assert(warning.contrast >= 4.5, JSON.stringify(warning));
  await f.fill('.issue-search input', '发布前');
  const filter = 'select[aria-label="筛选 Issue 状态"]';
  await key(f, 'Tab', 9);
  await f.evaluate(`document.querySelector('${filter}').focus()`);
  assert.equal(await f.evaluate(`getComputedStyle(document.querySelector('${filter}')).outlineWidth`), '2px');
  await f.poll(() => f.evaluate('document.querySelector(".issue-title strong")?.textContent === "发布前核对权限"'));
  await f.screenshot(`boardui-theme-${theme}-issue-125.png`);

  const projectRowMotion = 'getComputedStyle(document.querySelector("#sidebar-project-list button")).transitionDuration';
  assert.equal(await f.evaluate(projectRowMotion), '0.12s');
  await f.rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  assert.equal(await f.evaluate(projectRowMotion), '0s');
});

test('theme switches by keyboard, keeps readable host surfaces and survives a new Electron process', { timeout: 120000 }, async t => {
  let f = await openCanvasFixture(t);
  const directory = f.fixture;
  try {
    await f.click('.icon-rail [aria-label="设置"]');
    await f.screenshot('theme-before.png');
    await f.rpc('Emulation.setDeviceMetricsOverride', { width: 1100, height: 720, deviceScaleFactor: 1.25, mobile: false });
    const choices = await f.evaluate(`[...document.querySelectorAll(${JSON.stringify(themeChoices)})].map(radio=>({
      role: radio.type,
      label: radio.labels[0].textContent.trim(),
      height: radio.labels[0].getBoundingClientRect().height,
      icon: radio.labels[0].querySelector('svg')?.getAttribute('width')
    }))`);
    assert.deepEqual(choices.map(choice => choice.label), themeLabels);
    assert(choices.every(choice => choice.role === 'radio' && choice.height >= 36 && choice.icon === '16'));
    assert(await f.evaluate(`(() => {
      const picker = document.querySelector('[role=radiogroup][aria-labelledby]');
      const title = document.getElementById(picker.getAttribute('aria-labelledby')).getBoundingClientRect();
      const options = picker.querySelector('.theme-picker-options').getBoundingClientRect();
      return title.right < options.left && title.top > options.top && title.bottom < options.bottom;
    })()`), 'the theme label and choices share a row at the minimum desktop size');
    await f.rpc('Emulation.setDeviceMetricsOverride', { width: 640, height: 720, deviceScaleFactor: 1, mobile: false });
    const rows = await f.evaluate('[...document.querySelectorAll(".theme-choice")].map(label=>label.getBoundingClientRect().top)');
    assert.equal(new Set(rows).size, 3, 'a narrow settings area puts each theme on its own row');
    await f.rpc('Emulation.clearDeviceMetricsOverride');
    await f.evaluate("document.querySelector('.settings-navigation button:last-child').focus()");
    await key(f, 'Tab', 9);
    assert(await f.evaluate(`document.activeElement.matches(${JSON.stringify(chosenTheme)})`));
    assert.equal(await f.evaluate('getComputedStyle(document.activeElement.labels[0]).outlineWidth'), '2px');
    await f.rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    assert.equal(await f.evaluate("getComputedStyle(document.querySelector('.theme-choice')).transitionDuration"), '0s');
    await f.rpc('Emulation.setEmulatedMedia', { features: [] });
    await chooseTheme(f, 'dark');
    await f.poll(() => f.evaluate('localStorage.getItem("mixcat.theme")==="dark"'));
    const styles = await settingsContrast(f);
    for (const style of styles) assert(style.contrast >= 4.5, JSON.stringify(style));
    await f.screenshot('theme-dark-settings.png');
    await f.click('.icon-rail button', '项目'); await f.click('.page-heading button', '新建项目');
    assert(await f.evaluate('getComputedStyle(document.querySelector("dialog")).backgroundColor !== "rgb(255, 255, 255)"'));
    await f.screenshot('theme-dark-dialog.png');
    await f.click('dialog [aria-label="关闭新建项目"]');
    await f.close();
    f = await openCanvasFixture(t, directory);
    await f.poll(() => f.evaluate('document.documentElement?.dataset.theme === "dark"'));
    await f.click('.icon-rail [aria-label="设置"]');
    assert.equal(await f.evaluate('document.querySelector(".theme-picker input:checked").value'), 'dark');
    await chooseTheme(f, 'light');
    assert(await f.evaluate('getComputedStyle(document.documentElement).backgroundColor.match(/\\d+/g).slice(0,3).every(channel=>Number(channel)>=240)'), 'light theme uses a bright surface');
    const lightStyles = await settingsContrast(f);
    await f.click('.icon-rail button', '项目'); await f.click('.page-heading button', '新建项目');
    lightStyles.push(...await hostContrast(f, ['dialog input[placeholder]']));
    for (const style of lightStyles) {
      assert(style.contrast >= 4.5, JSON.stringify(style));
      if (style.borderContrast !== undefined) assert(style.borderContrast >= 3, JSON.stringify(style));
      if (style.placeholderContrast !== undefined) assert(style.placeholderContrast >= 4.5, JSON.stringify(style));
    }
    await f.screenshot('theme-light-dialog.png');
    await f.click('dialog [aria-label="关闭新建项目"]');
    console.log(JSON.stringify({ fixture: directory, styles, lightStyles }));
  } catch (error) { console.log(`Theme fixture: ${directory}`); await f.screenshot('theme-failure.png').catch(() => {}); throw error; }
});
