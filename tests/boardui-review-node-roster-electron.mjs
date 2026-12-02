import assert from 'node:assert/strict';
import test from 'node:test';
import { openBoarduiReviewFixture } from './boardui-review-electron-fixture.mjs';

const keys = { Enter: 13, ' ': 32, Escape: 27, Tab: 9, ArrowUp: 38, ArrowRight: 39, End: 35 };

test('042, 126 and 127 work without access to a production project', async t => {
  const ui = await openBoarduiReviewFixture(t, 'node-roster');
  await ui.poll(() => ui.evaluate("location.hash.startsWith('#/') && !!document.querySelector('.review-toolbar')"));

  async function open(number, slug, title) {
    await ui.evaluate(`location.hash = '#/${number}/${slug}'`);
    await ui.poll(() => ui.evaluate(`document.querySelector('.review-entry-id')?.innerText.startsWith('${number}')`));
    assert.equal(await ui.evaluate("document.querySelector('main h1').innerText"), title);
  }
  async function resize(width, height, deviceScaleFactor = 1) {
    await ui.rpc('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor, mobile: false });
    await ui.poll(() => ui.evaluate(`innerWidth === ${width} && devicePixelRatio === ${deviceScaleFactor}`));
  }
  async function theme(value) {
    await ui.evaluate(`(() => {
      const select = document.querySelector('select[aria-label="主题"]');
      select.value = '${value}';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await ui.poll(() => ui.evaluate(`document.documentElement.dataset.theme === '${value}'`));
  }
  async function reducedMotion(value) {
    await ui.rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: value ? 'reduce' : 'no-preference' }] });
    await ui.poll(() => ui.evaluate(`document.documentElement.dataset.reducedMotion === '${value}'`));
  }
  async function press(key) {
    for (const type of ['keyDown', 'keyUp']) {
      await ui.rpc('Input.dispatchKeyEvent', { type, key, code: key === ' ' ? 'Space' : key, windowsVirtualKeyCode: keys[key],
        ...(type === 'keyDown' && key === 'Enter' ? { text: '\r' } : {}) });
    }
  }
  async function focus(selector) {
    await ui.evaluate(`document.querySelector(${JSON.stringify(selector)}).focus({ preventScroll: true })`);
  }
  async function expectFocus(selector) {
    await ui.poll(() => ui.evaluate(`document.activeElement.matches(${JSON.stringify(selector)})`));
  }
  async function expectDialog(title) {
    await ui.poll(() => ui.evaluate(`!!document.querySelector('dialog[open][aria-label="${title}"]')`));
    return ui.evaluate("document.querySelector('dialog[open]').innerText");
  }
  async function closeDialog(selector) {
    await press('Escape');
    await ui.poll(() => ui.evaluate("!document.querySelector('dialog[open]')"));
    await expectFocus(selector);
  }
  async function noHorizontalPageScroll() {
    assert.equal(await ui.evaluate(`[document.documentElement, document.querySelector('main')].every(
      element => element.scrollWidth - element.clientWidth <= 1
    )`), true);
  }

  await t.test('042 exposes mixed state and changes only eligible IDs in the current search', async () => {
    await resize(1440, 860);
    await reducedMotion(false);
    await open('042', 'checkbox', '能力复选框');
    const group = '.capability-check-scope input';
    const row = name => `.capability-check-list input[aria-label="${name}"]`;
    const scope = () => ui.evaluate(`(() => {
      const { checked, disabled, indeterminate } = document.querySelector('${group}');
      return { checked, disabled, indeterminate };
    })()`);
    const ids = () => ui.evaluate("[...document.querySelectorAll('.capability-check-selection code')].map(code => code.textContent)");
    assert.deepEqual(await scope(), { checked: false, disabled: false, indeterminate: true });
    assert.deepEqual(await ids(), ['CAP-042-01']);
    const { nodes } = await ui.rpc('Accessibility.getFullAXTree');
    assert.equal(nodes.find(node => node.role?.value === 'checkbox' && node.name?.value === '选择当前结果')
      ?.properties.find(value => value.name === 'checked')?.value?.value, 'mixed');
    await ui.evaluate('document.activeElement.blur()');
    await ui.screenshot('review-042-capability-checkbox-wide.png');

    await focus(group);
    await press(' ');
    assert.deepEqual(await ids(), ['CAP-042-01', 'CAP-042-02']);
    assert.deepEqual(await ui.evaluate(`(() => {
      const { checked, disabled } = document.querySelector('${row('日志归档')}');
      return { checked, disabled };
    })()`), { checked: false, disabled: true });
    const search = 'input[aria-label="搜索能力"]';
    await ui.fill(search, '日志');
    await ui.poll(() => ui.evaluate("document.querySelector('.capability-check-scope > span').textContent === '当前 2 项 · 可选 1 项'"));
    assert.deepEqual(await scope(), { checked: true, disabled: false, indeterminate: false });
    await ui.click(group);
    assert.deepEqual(await ids(), ['CAP-042-01']);
    assert.match(await ui.evaluate("document.querySelector('.capability-check-selection').innerText"), /已选 1 项/);

    await resize(390, 900, 1.25);
    await theme('light');
    await reducedMotion(true);
    await ui.fill(search, '归档');
    await ui.poll(() => ui.evaluate("document.querySelector('.capability-check-list input').getAttribute('aria-label') === '日志归档'"));
    assert.deepEqual(await scope(), { checked: false, disabled: true, indeterminate: false });
    assert.equal(await ui.evaluate(`document.querySelector('${row('日志归档')}').checked`), false);
    await ui.fill(search, '');
    await ui.poll(() => ui.evaluate("document.querySelectorAll('.capability-check-list input').length === 3"));
    await ui.screenshot('review-042-capability-checkbox-narrow.png');
    await focus(row('日志摘要'));
    await press(' ');
    assert.deepEqual(await ids(), ['CAP-042-01', 'CAP-042-02']);
    assert.deepEqual(await ui.evaluate(`(() => {
      const input = document.querySelector('${group}');
      return [input.getBoundingClientRect().width, getComputedStyle(input, '::before').transitionDuration];
    })()`), [16, '0s']);
    await noHorizontalPageScroll();
  });

  await t.test('126 preserves the filtered roster, sort order, row focus and scroll in node configuration', async () => {
    await resize(1440, 860);
    await theme('dark');
    await reducedMotion(false);
    await open('126', 'template-hr', '项目节点清单概览');
    const dimensions = await ui.evaluate(`['.review-node-roster', '.roster-nodes', '.roster-summary'].map(
      selector => document.querySelector(selector).getBoundingClientRect().width
    )`);
    assert.deepEqual(dimensions, [896, 560, 272]);
    assert.deepEqual(await ui.evaluate("[...document.querySelectorAll('.roster-stages li > :last-child')].map(cell => cell.textContent)"),
      ['2', '2', '2', '2']);
    const rowIds = () => ui.evaluate("[...document.querySelectorAll('.roster-table-window tbody code')].map(code => code.textContent)");
    assert.equal((await rowIds()).length, 8);
    await ui.evaluate('document.activeElement.blur()');
    await ui.rpc('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1350, y: 655 });
    await ui.screenshot('review-126-node-roster-wide.png');
    await theme('light');
    assert.equal((await rowIds()).length, 8);
    await ui.screenshot('review-126-node-roster-light.png');
    await theme('dark');

    await ui.click('.roster-table-window thead button', '更新');
    assert.equal(await ui.evaluate("document.querySelector('.roster-table-window th[aria-sort=ascending] button').innerText.trim()"), '更新');
    assert.equal((await rowIds())[0], 'N-126-003');
    const allNodeAction = '.roster-config[aria-label$="N-126-019"]';
    const scrolled = await ui.evaluate("document.querySelector('.roster-table-window').scrollTop = 41; document.querySelector('.roster-table-window').scrollTop");
    assert.ok(scrolled > 0);
    await focus(allNodeAction);
    await press('Enter');
    assert.match(await expectDialog('节点配置'), /N-126-019/);
    await closeDialog(allNodeAction);
    assert.equal(await ui.evaluate("document.querySelector('.roster-table-window').scrollTop"), scrolled);

    await ui.click('button[aria-label="运行中，查看 2 个节点"]');
    await expectFocus('.roster-tabs [aria-selected="true"]');
    assert.deepEqual(await rowIds(), ['N-126-025', 'N-126-013']);
    assert.equal(await ui.evaluate("getComputedStyle(document.querySelector('.roster-table-window tbody')).animationDuration"), '0.16s');
    await press('Tab');
    await expectFocus('.roster-table-window');
    const first = '.roster-config[aria-label="打开配置，资料校对 N-126-025"]';
    const second = '.roster-config[aria-label="打开配置，资料校对 N-126-013"]';
    await press('Tab');
    await press('Tab');
    await press('Tab');
    await expectFocus(first);
    await press('Enter');
    assert.match(await expectDialog('节点配置'), /N-126-025[\s\S]*日期核对[\s\S]*Astra/);
    await ui.evaluate("Promise.all(document.querySelector('dialog[open]').getAnimations().map(animation => animation.finished)).then(() => true)");
    await ui.screenshot('review-126-node-configuration.png');
    await closeDialog(first);
    await press('Tab');
    await expectFocus(second);
    await press('Enter');
    assert.match(await expectDialog('节点配置'), /N-126-013[\s\S]*出处核对[\s\S]*Sol/);
    await closeDialog(second);
    assert.deepEqual(await rowIds(), ['N-126-025', 'N-126-013']);
    assert.equal(await ui.evaluate("document.querySelector('.roster-tabs [aria-selected=true]').innerText"), '运行中');
    await focus('.roster-tabs [aria-selected=true]');
    await press('ArrowRight');
    assert.deepEqual(await rowIds(), ['N-126-003', 'N-126-028']);
    await expectFocus('.roster-tabs [aria-selected=true]');

    await resize(390, 900, 1.25);
    await theme('violet');
    await reducedMotion(true);
    assert.equal(await ui.evaluate(`document.querySelector('.roster-summary').getBoundingClientRect().bottom
      < document.querySelector('.roster-nodes').getBoundingClientRect().top`), true);
    assert.equal(await ui.evaluate("getComputedStyle(document.querySelector('.roster-table-window tbody')).animationDuration"), '0s');
    await noHorizontalPageScroll();
    await ui.click('button[aria-label="运行中，查看 2 个节点"]');
    await ui.evaluate("document.querySelector('main').scrollTop = 0");
    await ui.screenshot('review-126-node-roster-narrow.png');
    await ui.evaluate("document.querySelector('.roster-nodes').scrollIntoView({ block: 'start' })");
    await ui.screenshot('review-126-node-roster-narrow-list.png');
  });

  await t.test('127 locates an exact history record and restores reading position and focus', async () => {
    await resize(1440, 860);
    await theme('light');
    await reducedMotion(false);
    await open('127', 'template-medical-profile', '单节点摘要与历史');
    assert.equal(await ui.evaluate("document.querySelector('.profile-name h2').innerText"), '跨季度发布资料一致性复核与可追溯审阅节点');
    assert.match(await ui.evaluate("document.querySelector('.profile-identity').innerText"), /N-127-027[\s\S]*角色[\s\S]*未提供/);
    assert.deepEqual(await ui.evaluate(`['.review-node-profile', '.profile-identity', '.profile-dates'].map(
      selector => document.querySelector(selector).getBoundingClientRect().width
    )`), [920, 304, 208]);
    const idConfig = '.profile-identity button';
    const currentRun = '.profile-actions button:first-child';
    const source = '.profile-actions button:last-child';
    await ui.click(idConfig);
    assert.match(await expectDialog('节点配置'), /N-127-027[\s\S]*未提供/);
    await closeDialog(idConfig);
    await ui.click(currentRun);
    assert.match(await expectDialog('运行记录'), /N-127-027[\s\S]*RUN-127-028/);
    await closeDialog(currentRun);

    const day = '.profile-dates [aria-pressed=true]';
    const historyDate = () => ui.evaluate("document.querySelector('.profile-history header p').textContent");
    await focus(day);
    await press('ArrowUp');
    assert.match(await historyDate(), /^2026-12-02/);
    assert.equal(await ui.evaluate("document.activeElement.querySelector('time').dateTime"), '2026-12-01');
    await press('Enter');
    assert.match(await historyDate(), /^2026-12-01/);
    const failure = '[data-event-id="EVT-127-021-8"]';
    await ui.click(failure);
    assert.match(await expectDialog('历史记录'), /EVT-127-021-8[\s\S]*RUN-127-021[\s\S]*失败[\s\S]*缺少运行回执编号/);
    await closeDialog(failure);
    await ui.screenshot('review-127-node-profile-wide.png');
    const reading = await ui.evaluate("document.querySelector('.profile-history-viewport').scrollTop = 65; document.querySelector('.profile-history-viewport').scrollTop");
    await ui.click(source);
    const result = '[data-event-id="EVT-127-028-8"][aria-current=location]';
    await expectFocus(result);
    assert.match(await historyDate(), /^2026-12-02/);
    assert.equal(await ui.evaluate(`(() => {
      const target = document.querySelector('${result}').getBoundingClientRect();
      const viewport = document.querySelector('.profile-history-viewport').getBoundingClientRect();
      return target.top >= viewport.top - 1 && target.bottom <= viewport.bottom + 1;
    })()`), true);
    await ui.screenshot('review-127-node-profile-location.png');
    await press('Enter');
    assert.match(await expectDialog('历史记录'), /N-127-027[\s\S]*EVT-127-028-8[\s\S]*RUN-127-028/);
    await closeDialog(result);
    await ui.click('.profile-history header button', '返回原位置');
    await expectFocus(source);
    assert.match(await historyDate(), /^2026-12-01/);
    assert.equal(await ui.evaluate("document.querySelector('.profile-history-viewport').scrollTop"), reading);

    await resize(390, 900, 1.25);
    await theme('dark');
    await reducedMotion(true);
    assert.equal(await ui.evaluate(`['.profile-identity', '.profile-current', '.profile-dates', '.profile-history']
      .map(selector => document.querySelector(selector).getBoundingClientRect().top)
      .every((top, index, tops) => !index || top > tops[index - 1])`), true);
    assert.equal(await ui.evaluate("getComputedStyle(document.querySelector('.profile-history-list')).animationDuration"), '0s');
    await noHorizontalPageScroll();
    await ui.evaluate("document.querySelector('main').scrollTop = 0");
    await ui.screenshot('review-127-node-profile-narrow.png');
    const narrowReading = await ui.evaluate(`(() => {
      const main = document.querySelector('main');
      const viewport = document.querySelector('.profile-history-viewport');
      main.scrollTop = 150;
      viewport.scrollTop = 52;
      return [main.scrollTop, viewport.scrollTop];
    })()`);
    await focus(source);
    await press('Enter');
    await expectFocus(result);
    await ui.screenshot('review-127-node-profile-narrow-location.png');
    const returnSource = '.profile-history header button';
    await focus(returnSource);
    await press('Enter');
    await expectFocus(source);
    assert.deepEqual(await ui.evaluate("[document.querySelector('main').scrollTop, document.querySelector('.profile-history-viewport').scrollTop]"),
      narrowReading);
    await focus(day);
    await press('End');
    await press('Enter');
    assert.match(await ui.evaluate("document.querySelector('.profile-history-empty').innerText"), /2026-12-03.*暂无此节点/);
  });
});
