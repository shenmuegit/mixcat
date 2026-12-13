import assert from 'node:assert/strict';
import test from 'node:test';
import { openBoarduiReviewFixture } from './boardui-review-electron-fixture.mjs';

test('BoardUI node history and search evidence render inside the isolated Electron review', async t => {
  const { evaluate, rpc, click, poll, screenshot } = await openBoarduiReviewFixture(t, 'node-profile');
  const read = selector => evaluate(`document.querySelector(${JSON.stringify(selector)})?.innerText ?? ''`);
  const focus = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);
  const focused = selector => poll(() => evaluate(`document.activeElement.matches(${JSON.stringify(selector)})`));
  const resize = (width, deviceScaleFactor = 1) => rpc('Emulation.setDeviceMetricsOverride', {
    width, height: 960, deviceScaleFactor, mobile: false,
  });
  const media = reduce => rpc('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: reduce ? 'reduce' : 'no-preference' }],
  });
  const dialog = 'main dialog[open]';
  const day = date => `main .node-profile-calendar button[data-day="${date}"]`;
  const control = name => `main button[aria-label="${name}"]`;
  const currentRun = '.node-profile-readout output[aria-label="所选日期运行数"]';
  const currentToken = '.node-profile-readout output[aria-label="所选日期 token 用量"]';

  async function key(key, windowsVirtualKeyCode) {
    for (const type of ['keyDown', 'keyUp']) {
      await rpc('Input.dispatchKeyEvent', {
        type, key, code: key, windowsVirtualKeyCode,
        ...(type === 'keyDown' && key === 'Enter' ? { text: '\r' } : {}),
      });
    }
  }

  async function openCase(hash, title) {
    await evaluate(`location.hash = ${JSON.stringify(hash)}`);
    await poll(() => evaluate(`document.querySelector('main .review-entry-id')?.innerText.startsWith(${JSON.stringify(hash.slice(2, 5))})`));
    await focused('main h1');
    assert.equal(await read('main h1'), title);
  }

  async function choose(nodeId) {
    await evaluate(`(() => {
      const control = document.querySelector('main select[aria-label="节点档案"]');
      control.value = ${JSON.stringify(nodeId)};
      control.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await poll(() => evaluate(`document.querySelector('main .node-profile')?.dataset.node === ${JSON.stringify(nodeId)}`));
  }

  async function exitDialog(trigger) {
    await key('Escape', 27);
    await focused(trigger);
    assert.equal(await read(dialog), '');
  }

  async function checkCalendarTargets() {
    const geometry = await evaluate(`(() => {
      const targets = [...document.querySelectorAll('.node-profile-calendar button')];
      const boxes = targets.map(target => target.getBoundingClientRect());
      return {
        hitSize: [Math.min(...boxes.map(box => box.width)), Math.min(...boxes.map(box => box.height))],
        overlap: boxes.some((box, index) => boxes.slice(index + 1).some(next =>
          box.left < next.right && box.right > next.left && box.top < next.bottom && box.bottom > next.top)),
        marker: getComputedStyle(targets[0], '::before').width,
      };
    })()`);
    assert.deepEqual(geometry, { hitSize: [24, 24], overlap: false, marker: '12px' });
  }

  async function checkCalendarContrast() {
    for (const theme of ['light', 'violet', 'dark']) {
      await evaluate(`(() => {
        const select = document.querySelector('.review-toolbar select[aria-label="主题"]');
        select.value = '${theme}';
        select.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await poll(() => evaluate(`document.documentElement.dataset.theme === '${theme}'`));
      const contrast = await evaluate(`(() => {
        const ink = document.createElement('canvas').getContext('2d');
        function brightness(color) {
          ink.fillStyle = color;
          ink.fillRect(0, 0, 1, 1);
          const [red, green, blue] = [...ink.getImageData(0, 0, 1, 1).data].map(channel => {
            const normalized = channel / 255;
            return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
        }
        const profile = document.querySelector('.node-profile');
        const surface = brightness(getComputedStyle(profile).backgroundColor);
        return ['empty', 'some', 'many', 'unknown'].map(tone => {
          const button = profile.querySelector('.node-profile-calendar button[data-tone="' + tone + '"]');
          const border = brightness(getComputedStyle(button, '::before').borderTopColor);
          return (Math.max(surface, border) + 0.05) / (Math.min(surface, border) + 0.05);
        });
      })()`);
      assert.ok(contrast.every(ratio => ratio >= 3), `${theme}: ${contrast.join(', ')}`);
    }
  }

  async function checkTrendTargets() {
    assert.deepEqual(await evaluate(`(() => {
      const plots = [...document.querySelectorAll('.node-profile-plot-scroll')];
      const main = document.querySelector('main');
      return {
        plots: plots.map(plot => {
          const targets = [...plot.querySelectorAll('.review-trend__targets button')].map(button => button.getBoundingClientRect());
          return targets.length === 30 && plot.scrollWidth > plot.clientWidth && targets.every((box, index) =>
            box.width >= 24 && box.height >= 24 && (index === 0 || targets[index - 1].right <= box.left));
        }),
        pageFits: main.scrollWidth === main.clientWidth,
      };
    })()`), { plots: [true, true], pageFits: true });
  }

  await rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
  await media(false);
  await resize(1300);
  await focused('main h1');

  await t.test('129 scopes count, token, calendar, and source records to the same node and day', async () => {
    await openCase('#/129/template-ai-profile', '节点活动档案');
    const range = '.node-profile-range output';
    const plots = '.node-profile-plots';
    assert.match(await read('.node-profile'), /发布核对项目.*交付核对.*活跃.*Asia\/Shanghai.*UTC\+08:00/s);
    assert.equal(await read(range), '2026-11-01 至 2026-11-30');
    assert.equal(await read('.node-profile-window-total'), '11 次');
    assert.equal(await evaluate("document.querySelectorAll('.node-profile-calendar button').length"), 365);
    await checkCalendarTargets();
    await checkCalendarContrast();
    assert.match(await read('.node-profile-token-note'), /项目时区 Asia\/Shanghai.*本节点.*回执 ID.*去重.*用量.*未知.*样例运行回执/);
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(plots)}).getAnimations().length`), 0);
    await checkTrendTargets();
    await click(range);
    await screenshot('review-129-node-profile-wide.png');

    await focus(day('2026-11-18'));
    await key('ArrowUp', 38);
    await focused(day('2026-11-17'));
    await key('ArrowDown', 40);
    await focused(day('2026-11-18'));
    await key('ArrowRight', 39);
    await focused(day('2026-11-25'));
    assert.equal(await read(currentRun), '1 次');
    assert.equal(await read(currentToken), '未知');
    await key('Enter', 13);
    await focused(`${dialog} h2 span`);
    assert.deepEqual(await evaluate(`(() => {
      const dialog = document.querySelector('main dialog[open]');
      const close = dialog.querySelector('.dialog-close').getBoundingClientRect();
      const probe = document.createElement('div');
      probe.style.color = 'var(--theme-backdrop)';
      dialog.append(probe);
      const matches = getComputedStyle(dialog, '::backdrop').backgroundColor === getComputedStyle(probe).color;
      probe.remove();
      return [close.width, close.height, matches];
    })()`), [32, 32, true]);
    assert.match(await read(dialog), /2026-11-25.*1 次.*未知.*RUN-129-10/s);
    await exitDialog(day('2026-11-25'));
    await key('ArrowLeft', 37);
    await focused(day('2026-11-18'));
    assert.equal(await read(currentRun), '2 次');
    assert.equal(await read(currentToken), '1,150 token');
    assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('${plots} button[aria-pressed="true"]'), button => button.getAttribute('aria-label'))`), [
      '2026-11-18，2 次运行', '2026-11-18，1,150 token',
    ]);
    await key('Enter', 13);
    assert.match(await read(dialog), /2026-11-18.*00:02.*RUN-129-07.*400 token.*09:03.*RUN-129-08.*750 token/s);
    assert.doesNotMatch(await read(dialog), /RUN-129-06|重复回执|ARC-129/);
    await screenshot('review-129-node-profile-details.png');
    await exitDialog(day('2026-11-18'));

    await click(day('2026-11-19'));
    assert.equal(await read(currentRun), '未知');
    assert.match(await read(dialog), /2026-11-19.*运行历史不可用/s);
    await exitDialog(day('2026-11-19'));
    await click(day('2026-11-20'));
    assert.equal(await read(currentRun), '0 次');
    assert.equal(await read(currentToken), '0 token');
    assert.match(await read(dialog), /2026-11-20.*0 次.*当天没有运行记录/s);
    await exitDialog(day('2026-11-20'));

    const next = control('下月');
    await click(next);
    assert.equal(await read(range), '2026-11-03 至 2026-12-02');
    assert.equal(await read('.node-profile-window-total'), '12 次');
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(plots)}).getAnimations()[0]?.effect.getTiming().duration`), 160);
    await click(control('运行明细'));
    assert.match(await read(dialog), /2026-11-03 至 2026-12-02.*12 次.*RUN-129-13/s);
    assert.doesNotMatch(await read(dialog), /RUN-129-01|ARC-129|重复回执/);
    await exitDialog(control('运行明细'));

    await choose('NODE-129-02');
    assert.match(await read('.node-profile'), /交付核对.*已归档.*NODE-129-02/s);
    assert.equal(await read('.node-profile-window-total'), '3 次');
    await focus(day('2026-10-09'));
    await key('Enter', 13);
    assert.match(await read(dialog), /2 次.*1,200 token.*ARC-129-02.*ARC-129-03/s);
    assert.doesNotMatch(await read(dialog), /RUN-129/);
    await screenshot('review-129-node-profile-archived.png');
    await exitDialog(day('2026-10-09'));

    await choose('NODE-129-03');
    assert.match(await read('.node-profile'), /没有可用的运行历史/);
    assert.equal(await read('.node-profile-window-total'), '未知');
    assert.equal(await read(currentToken), '未知');
    await choose('NODE-129-01');
    assert.equal(await read(range), '2026-11-03 至 2026-12-02');
    await click(control('返回会话'));
    assert.match(await read('.node-profile-session'), /发布核对项目.*交付核对.*NODE-129-01/s);
    await click(control('查看节点活动档案'));
    await focused(control('返回会话'));
    assert.equal(await read(range), '2026-11-03 至 2026-12-02');

    await resize(620, 1.25);
    await media(true);
    await poll(() => evaluate("document.documentElement.dataset.reducedMotion === 'true'"));
    await click(control('上月'));
    assert.equal(await read(range), '2026-11-01 至 2026-11-30');
    await checkCalendarTargets();
    await checkTrendTargets();
    assert.equal(await evaluate(`(() => {
      const section = document.querySelector(${JSON.stringify(plots)});
      const scrollers = [...section.querySelectorAll('.node-profile-plot-scroll')];
      const calendar = document.querySelector('.node-profile-calendar-scroll');
      return section.getAnimations().length === 0 && scrollers.length === 2
        && scrollers[1].getBoundingClientRect().top > scrollers[0].getBoundingClientRect().bottom
        && scrollers.every(element => element.scrollWidth > element.clientWidth)
        && calendar.scrollWidth > calendar.clientWidth
        && document.querySelector('main').scrollWidth === document.querySelector('main').clientWidth;
    })()`), true);
    await screenshot('review-129-node-profile-compact.png');
    await evaluate("document.querySelector('.node-profile-trends').scrollIntoView({ block: 'start' })");
    await screenshot('review-129-node-profile-compact-charts.png');

    const bars = '.node-profile-plot:first-child .review-trend__targets button';
    await focus(`${bars}[aria-pressed="true"]`);
    await key('Home', 36);
    await focused(`${bars}[aria-label^="2026-11-01"]`);
    await key('End', 35);
    const lastBar = `${bars}[aria-label^="2026-11-30"]`;
    await focused(lastBar);
    assert.equal(await evaluate(`(() => {
      const target = document.querySelector(${JSON.stringify(lastBar)});
      const zone = target.closest('.node-profile-plot-scroll').getBoundingClientRect();
      const box = target.getBoundingClientRect();
      return box.left >= zone.left && box.right <= zone.right;
    })()`), true);
    await key('Enter', 13);
    assert.match(await read(dialog), /2026-11-30.*0 次.*当天没有运行记录/s);
    await exitDialog(lastBar);

    await focus(day('2026-11-30'));
    for (const date of ['2026-12-07', '2026-12-14', '2026-12-21', '2026-12-28']) {
      await key('ArrowRight', 39);
      await focused(day(date));
    }
    for (const date of ['2026-12-29', '2026-12-30', '2026-12-31']) {
      await key('ArrowDown', 40);
      await focused(day(date));
    }
    const end = day('2026-12-31');
    const edge = await evaluate(`(() => {
      const target = document.querySelector(${JSON.stringify(end)});
      const zone = target.closest('.node-profile-calendar-scroll').getBoundingClientRect();
      const box = target.getBoundingClientRect();
      return box.left >= zone.left && box.right <= zone.right ? { x: box.left + 3, y: box.top + 3 } : null;
    })()`);
    assert.ok(edge);
    await key('Enter', 13);
    assert.match(await read(dialog), /2026-12-31.*运行历史不可用/s);
    await exitDialog(end);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await rpc('Input.dispatchMouseEvent', { type, ...edge, button: 'left', clickCount: 1 });
    }
    assert.match(await read(dialog), /2026-12-31.*运行历史不可用/s);
    await exitDialog(end);
  });

  await t.test('091 keeps a search, two verified sources, and a failure distinct from the answer', async () => {
    await media(false);
    await resize(1300);
    await openCase('#/091/web-search', '检索过程记录');
    const trace = '.node-search-trace';
    const request = '.node-search-request';
    const answer = '.node-search-answer';
    assert.match(await read(answer), /交付清单/);
    assert.equal(await evaluate(`document.querySelector('${trace}').open`), false);
    assert.equal(await evaluate(`Math.round(document.querySelector('${trace}').getBoundingClientRect().top - document.querySelector('${request}').getBoundingClientRect().bottom)`), 12);
    await click(`${trace} summary`, '展开检索记录');
    assert.equal(await evaluate(`document.querySelector('${trace}').open`), true);
    assert.equal(await evaluate(`document.querySelectorAll('${trace} [data-event]').length`), 4);
    assert.match(await read(trace), /搜索.*发布前交付核对清单.*guides\.example\/release-checklist.*reference\.example\/handoff.*读取失败.*来源响应超时/s);
    assert.equal(await evaluate(`document.querySelector('${trace}').getAnimations({ subtree: true }).length`), 0);
    await screenshot('review-091-search-trace.png');

    const source = `${trace} button[data-source="https://guides.example/release-checklist"]`;
    await click(source, '查看来源预览');
    assert.match(await read(`${trace} output:not([hidden])`), /https:\/\/guides\.example\/release-checklist/);
    await key('Enter', 13);
    assert.equal(await read(`${trace} output:not([hidden])`), '');
    assert.equal(await evaluate('document.querySelectorAll(\'main a[href^="http"]\').length'), 0);
    await click(`${trace} summary`, '收起检索记录');
    assert.equal(await evaluate(`document.querySelector('${trace}').open`), false);
    assert.match(await read(answer), /交付清单/);

    await click(control('重放本轮'));
    assert.equal(await evaluate(`document.querySelector('${trace}').getAnimations({ subtree: true })[0]?.effect.getTiming().duration`), 160);
    await resize(620, 1.25);
    await media(true);
    await poll(() => evaluate("document.documentElement.dataset.reducedMotion === 'true'"));
    await click(control('重放本轮'));
    assert.equal(await evaluate(`document.querySelector('${trace}').getAnimations({ subtree: true }).length`), 0);
    assert.equal(await evaluate("document.querySelector('main').scrollWidth === document.querySelector('main').clientWidth"), true);
    await click(`${trace} button[data-source="https://reference.example/handoff"]`, '查看来源预览');
    assert.match(await read(`${trace} output:not([hidden])`), /https:\/\/reference\.example\/handoff/);
    await screenshot('review-091-search-trace-compact.png');
  });
});
