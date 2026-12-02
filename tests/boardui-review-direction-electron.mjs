import assert from 'node:assert/strict';
import test from 'node:test';
import { openBoarduiReviewFixture } from './boardui-review-electron-fixture.mjs';

const stage = '.review-direction-stage';
const tablist = '[role="tablist"][aria-label="工作区页签"]';
const selected = tablist + ' [role="tab"][aria-selected="true"]';
const trigger = stage + ' button[aria-haspopup="dialog"]';
const popup = stage + ' [role="dialog"]';

test('002–004 demonstrate direction in the isolated BoardUI review', async t => {
  const ui = await openBoarduiReviewFixture(t, 'direction');
  const query = selector => 'document.querySelector(' + JSON.stringify(selector) + ')';
  const text = selector => ui.evaluate(query(selector) + "?.innerText ?? ''");
  const active = selector => ui.evaluate('document.activeElement.matches(' + JSON.stringify(selector) + ')');
  const focus = selector => ui.evaluate(query(selector) + '.focus({ preventScroll: true })');
  const key = async (key, windowsVirtualKeyCode) => {
    for (const type of ['keyDown', 'keyUp']) await ui.rpc('Input.dispatchKeyEvent', {
      type, key, code: key, windowsVirtualKeyCode, ...(type === 'keyDown' && key === 'Enter' ? { text: '\r' } : {}),
    });
  };
  const resize = (width, height, deviceScaleFactor = 1) => ui.rpc('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor, mobile: false,
  });
  const enter = async (id, slug, title) => {
    const hash = '#/' + id + '/' + slug;
    await ui.evaluate('location.hash = ' + JSON.stringify(hash));
    await ui.poll(() => text('.review-entry-id').then(value => value === id + ' · ' + slug + ' · 技术验收'));
    assert.equal(await text('main h1'), title);
    assert.equal(await ui.evaluate('Boolean(' + query(stage) + ')'), true, hash + ' has an interactive sample');
  };
  const direction = async dir => {
    await ui.click('.review-direction-control label', dir.toUpperCase());
    assert.equal(await ui.evaluate('getComputedStyle(' + query(stage) + ').direction'), dir);
    assert.equal(await ui.evaluate('getComputedStyle(' + query('.review-main') + ').direction'), 'ltr');
  };
  const checkSelection = async title => {
    assert.equal(await text(selected), title);
    assert.equal(await active(selected), true);
    assert.equal(await ui.evaluate(query(selected) + '.tabIndex'), 0);
    assert.equal(await ui.evaluate('!document.getElementById(' + query(selected) + '.getAttribute("aria-controls")).hidden'), true);
  };
  const rect = selector => ui.evaluate(query(selector) + '.getBoundingClientRect().toJSON()');

  await ui.poll(() => ui.evaluate("Boolean(document.querySelector('.review-catalogue a'))"));
  await ui.rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
  await ui.rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await resize(1100, 900);

  await t.test('002 uses screen-direction arrows and opens one correctly aligned native popover', async () => {
    await enter('002', 'direction', '文字与界面方向');
    const anchors = {};
    const originals = () => ui.evaluate('Array.from(document.querySelectorAll(".review-direction-artifacts code"), el => [el.textContent, getComputedStyle(el).direction])');
    const original = await originals();
    assert.deepEqual(original, [
      ['C:\\Projects\\交付核对\\release notes.md', 'ltr'],
      ['handoff({ from: "A", to: "B" });', 'ltr'],
    ]);
    for (const dir of ['ltr', 'rtl']) {
      await direction(dir);
      await focus(selected);
      await key('Home', 36);
      await checkSelection('概览');
      const first = await rect(selected);
      await key(dir === 'ltr' ? 'ArrowRight' : 'ArrowLeft', dir === 'ltr' ? 39 : 37);
      await checkSelection('节点会话');
      const next = await rect(selected);
      assert.ok(dir === 'ltr' ? next.left > first.left : next.left < first.left);
      await focus(trigger);
      await key('Enter', 13);
      const opened = popup + ':popover-open';
      await ui.poll(() => active(opened + ' button'));
      assert.equal(await ui.evaluate(query(trigger) + '.getAttribute("aria-expanded")'), 'true');
      assert.equal(await ui.evaluate('getComputedStyle(' + query(opened) + ').direction'), dir);
      assert.match(await text(opened), /节点会话/);
      const button = await rect(trigger);
      const panel = await rect(opened);
      const inlineEdge = dir === 'ltr' ? 'left' : 'right';
      assert.ok(Math.abs(panel[inlineEdge] - button[inlineEdge]) <= 1, dir + ' inline-start aligns with trigger');
      assert.ok(panel.top >= button.bottom && panel.top - button.bottom <= 12, dir + ' opens next to trigger');
      anchors[dir] = { button: button[inlineEdge], panel: panel[inlineEdge], gap: panel.top - button.bottom };
      await ui.screenshot('direction-002-' + dir + '.png');
      if (dir === 'ltr') await key('Escape', 27);
      else await key('Enter', 13);
      await ui.poll(() => ui.evaluate(query(trigger) + '.getAttribute("aria-expanded") === "false"'));
      assert.equal(await active(trigger), true);
      assert.equal(await ui.evaluate('Boolean(' + query(opened) + ')'), false);
    }
    assert.deepEqual(await originals(), original);
    console.log(JSON.stringify({ anchors }));
  });

  await t.test('003 scrolls the nearest horizontal rail while keeping the outer vertical position', async () => {
    await enter('003', 'scroll-direction', '横向滚动方向');
    await resize(360, 640, 1.25);
    const measurements = {};
    for (const dir of ['ltr', 'rtl']) {
      await direction(dir);
      const page = await ui.evaluate('(() => { const main = document.querySelector(".review-main"); main.scrollTop = 80; return main.scrollTop; })()');
      assert.ok(page > 0, 'the outer scroller starts at a non-zero position');
      assert.equal(await ui.evaluate('document.documentElement.scrollWidth <= innerWidth'), true);
      const position = () => ui.evaluate(query(tablist) + '.scrollLeft');
      const checkVisible = async title => {
        await checkSelection(title);
        const tab = await rect(selected);
        const rail = await rect(tablist);
        assert.ok(tab.left >= rail.left && tab.right <= rail.right, 'focused tab is fully inside its rail');
        assert.equal(await ui.evaluate(query('.review-main') + '.scrollTop'), page);
        assert.equal(await ui.evaluate('window.scrollY'), 0);
      };
      await focus(selected);
      await key('Home', 36);
      await checkVisible('概览');
      const start = await position();
      await key('End', 35);
      await checkVisible('活动档案');
      const end = await position();
      assert.ok(dir === 'ltr' ? end > start : end < start);
      await key(dir === 'ltr' ? 'ArrowLeft' : 'ArrowRight', dir === 'ltr' ? 37 : 39);
      await checkVisible('项目资料');
      await key(dir === 'ltr' ? 'ArrowRight' : 'ArrowLeft', dir === 'ltr' ? 39 : 37);
      await checkVisible('活动档案');
      await ui.screenshot('direction-003-' + dir + '-360.png');
      await key('Home', 36);
      await checkVisible('概览');
      measurements[dir] = { start, end, page };
    }
    console.log(JSON.stringify({ rail: measurements }));
  });

  await t.test('004 mirrors navigation while preserving playback, flow and their accessible names', async () => {
    await resize(1100, 900);
    await enter('004', 'directional-icon', '可镜像方向图标');
    const button = label => stage + ' button[aria-label="' + label + '"]';
    const mirror = label => ui.evaluate('getComputedStyle(' + query(button(label) + ' svg') + ').transform');
    const flow = stage + ' [role="img"][aria-label="由 A 发起，B 接收"]';
    const flowVisual = () => ui.evaluate('Array.from(' + query(flow) + '.children, element => [element.textContent, element.getBoundingClientRect().left, getComputedStyle(element).transform])');
    await direction('ltr');
    assert.equal(await mirror('返回概览'), 'none');
    assert.equal(await mirror('收起侧栏'), 'none');
    assert.equal(await mirror('播放交接'), 'none');
    const ltrFlow = await flowVisual();
    assert.ok(ltrFlow[0][1] < ltrFlow[1][1] && ltrFlow[1][1] < ltrFlow[2][1]);
    await direction('rtl');
    assert.equal(await mirror('返回概览'), 'matrix(-1, 0, 0, 1, 0, 0)');
    assert.equal(await mirror('收起侧栏'), 'matrix(-1, 0, 0, 1, 0, 0)');
    assert.equal(await mirror('播放交接'), 'none');
    const rtlFlow = await flowVisual();
    assert.ok(rtlFlow[0][1] < rtlFlow[1][1] && rtlFlow[1][1] < rtlFlow[2][1]);
    assert.deepEqual(rtlFlow.map(([name, , transform]) => [name, transform]), ltrFlow.map(([name, , transform]) => [name, transform]));
    assert.match(rtlFlow[0][0], /^A/);
    assert.match(rtlFlow[2][0], /^B/);
    await ui.click(button('收起侧栏'));
    assert.equal(await ui.evaluate(query(button('展开侧栏')) + '.getAttribute("aria-expanded")'), 'false');
    assert.equal(await ui.evaluate('document.getElementById(' + query(button('展开侧栏')) + '.getAttribute("aria-controls")).hidden'), true);
    await ui.click(button('展开侧栏'));
    await focus(selected);
    await key('ArrowLeft', 37);
    await checkSelection('节点会话');
    await ui.click(button('返回概览'));
    await checkSelection('概览');
    await ui.click('.review-motion-control input');
    await ui.click(button('播放交接'));
    assert.equal(await text('.review-direction-playback'), 'B 已接收');
    await ui.click(trigger);
    assert.equal(await ui.evaluate('getComputedStyle(' + query(popup) + ').animationName'), 'none');
    await key('Escape', 27);
    await focus('.review-toolbar select');
    await key('End', 35);
    await ui.poll(() => ui.evaluate('document.documentElement.dataset.theme === "violet"'));
    await focus(selected);
    await ui.screenshot('direction-004-rtl-violet.png');
    console.log(JSON.stringify({ flow: { ltr: ltrFlow, rtl: rtlFlow } }));
  });
});
