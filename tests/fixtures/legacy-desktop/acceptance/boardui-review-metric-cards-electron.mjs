import assert from 'node:assert/strict';
import test from 'node:test';
import { openBoarduiReviewFixture } from './boardui-review-electron-fixture.mjs';

test('BoardUI metric cards review fixed records only', async t => {
  const { evaluate, rpc, click, poll, screenshot } = await openBoarduiReviewFixture(t, 'metric-cards');
  const dialog = 'main dialog[open]';
  const resize = (width, height = 860) => rpc('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor: 1, mobile: false,
  });
  const contents = selector => evaluate(`document.querySelector(${JSON.stringify(selector)})?.innerText ?? ''`);
  const focus = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);
  const hasFocus = selector => poll(() => evaluate(`document.activeElement.matches(${JSON.stringify(selector)})`));
  const settled = () => evaluate(`Promise.all(document.getAnimations().map(animation => animation.finished.catch(() => {})))`);
  const effects = () => evaluate(`({
    resources: performance.getEntriesByType('resource').map(entry => entry.name),
    local: Object.entries(localStorage), session: Object.entries(sessionStorage),
  })`);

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
    await hasFocus('main h1');
    assert.equal(await contents('main h1'), title);
  }

  async function closeDetails(trigger) {
    await key('Escape', 27);
    await hasFocus(trigger);
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(dialog)}) === null`), true);
  }

  await resize(1280);
  await rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await poll(() => evaluate('document.documentElement.hasAttribute("data-reduced-motion")'));
  const originalEffects = await effects();

  await t.test('086 separates known zero, distinct records and missing data for each time window', async () => {
    await openCase('#/086/stat-cards', '项目执行摘要');
    const cards = 'main article';
    const waiting = `${cards}:nth-child(1) button`;
    const review = `${cards}:nth-child(2) button`;
    const failure = `${cards}:nth-child(3) button`;
    assert.match(await contents(`${cards}:nth-child(1)`), /待回答\s*0\s*项.*12 月 2 日 09:00.*12:00.*UTC\+08:00/s);
    assert.match(await contents(`${cards}:nth-child(2)`), /待核对\s*2\s*项.*12 月 2 日 09:00.*12:00/s);
    assert.match(await contents(`${cards}:nth-child(3)`), /失败运行\s*暂无数据.*12 月 2 日 09:00/s);
    assert(await evaluate(`(() => {
      const articles = [...document.querySelectorAll(${JSON.stringify(cards)})];
      const boxes = articles.map(card => card.getBoundingClientRect());
      const detailPositions = articles.map(card => card.querySelector('button').getBoundingClientRect().top);
      return boxes.length === 3 && boxes.every(box => box.top === boxes[0].top && Math.abs(box.width - boxes[0].width) < 1)
        && detailPositions.every(top => top === detailPositions[0]);
    })()`));
    await screenshot('review-086-stat-cards-wide.png');

    await focus(review);
    await key('Enter', 13);
    assert.match(await contents(dialog), /待核对.*12 月 2 日 09:00.*12:00.*共 2 项/s);
    assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('${dialog} li code'), code => code.textContent)`), ['REV-014', 'REV-018']);
    await screenshot('review-086-stat-cards-detail.png');
    await closeDetails(review);
    await click(waiting);
    assert.match(await contents(dialog), /共 0 项.*这个时间窗内没有待回答事项/s);
    await closeDetails(waiting);
    await click(failure);
    assert.match(await contents(dialog), /暂无数据.*未取得所选时间窗的失败运行记录/s);
    await closeDetails(failure);
    const rules = 'main button[aria-label="统计口径"]';
    await click(rules);
    assert.match(await contents(dialog), /09:00.*12:00.*唯一事项.*唯一运行 ID/s);
    await closeDetails(rules);

    await click('main [role="group"][aria-label="统计时间窗"] button', '12 月 1 日');
    assert.match(await contents(`${cards}:nth-child(1)`), /待回答\s*1\s*项.*12 月 1 日/s);
    assert.match(await contents(`${cards}:nth-child(3)`), /失败运行\s*1\s*次.*12 月 1 日/s);
    await resize(390, 960);
    await settled();
    assert(await evaluate(`(() => {
      const boxes = [...document.querySelectorAll(${JSON.stringify(cards)})].map(card => card.getBoundingClientRect());
      const main = document.querySelector('main');
      return boxes.every((box, index) => box.right <= innerWidth && (!index || box.top > boxes[index - 1].bottom)) && main.scrollWidth === main.clientWidth;
    })()`));
    await screenshot('review-086-stat-cards-narrow.png');
    await click('.review-motion-control input');
    await click('main [role="group"][aria-label="统计时间窗"] button', '12 月 2 日');
    assert.match(await contents(`${cards}:nth-child(1)`), /待回答\s*0\s*项/);
    assert.equal(await evaluate("getComputedStyle(document.querySelector('.boardui-metric-cases__stat-grid')).animationName"), 'none');
    await click('.review-motion-control input');
  });

  await t.test('090 keeps the full node summary readable at 320 px and opens available configuration', async () => {
    await resize(320, 960);
    await openCase('#/090/patient-info-card', '节点摘要');
    const card = 'main article';
    const config = `${card} button[aria-haspopup="dialog"]`;
    const choices = 'main [role="group"][aria-label="节点样例"] button';
    assert.match(await contents(card), /运营巡检.*角色.*跨区域订阅扣费异常复核与历史退款台账一致性检查负责人.*模型.*gpt-5\.4.*状态.*就绪.*最近活动.*12 月 2 日 10:08/s);
    assert(await evaluate(`(() => {
      const card = document.querySelector(${JSON.stringify(card)});
      const role = card.querySelector('dd');
      const rowHeight = parseFloat(getComputedStyle(role).lineHeight);
      const main = card.closest('main');
      return card.getBoundingClientRect().right <= innerWidth && main.scrollWidth === main.clientWidth && role.clientHeight > rowHeight;
    })()`));
    await screenshot('review-090-node-summary-320.png');

    await click(config);
    assert.match(await contents(dialog), /运营巡检 · 节点配置.*N-201.*模型.*gpt-5\.4.*推理强度.*高.*工作指令.*逐笔核对订阅扣费与退款台账/s);
    await closeDetails(config);
    await click(choices, '账单核对');
    assert.match(await contents(card), /账单核对.*模型.*未分配.*待配置.*最近活动.*暂未提供/s);
    assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('${card} header, ${card} dl'), node => getComputedStyle(node).animationDuration)`), ['0s', '0.14s']);
    await click(config);
    assert.match(await contents(dialog), /账单核对 · 节点配置.*N-202.*模型.*未分配/s);
    await closeDetails(config);

    await click('.review-motion-control input');
    await click(choices, '旧版退款核对');
    assert.match(await contents(card), /旧版退款核对.*角色.*模型.*gpt-5\.2.*已移除.*保留历史资料.*11 月 28 日 18:10/s);
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(config)})`), null);
    assert.equal(await evaluate(`document.querySelector('${card}').getAnimations({ subtree: true }).length`), 0);
    await screenshot('review-090-node-summary-archived.png');
    await click('.review-motion-control input');
  });

  await t.test('107 moves one task to running and keeps the task snapshot total and identities', async () => {
    await resize(1280);
    await openCase('#/107/stage-bars-card', '项目当前任务分布');
    const card = 'main article';
    const rows = `${card} li button`;
    const stage = label => `${rows}[aria-label^="查看${label}任务"]`;
    const scopes = 'main [role="group"][aria-label="任务快照样例"] button';
    const ids = () => evaluate(`Array.from(document.querySelectorAll('${dialog} li code'), item => item.textContent)`);
    assert.match(await contents(card), /快照.*12 月 2 日 10:30.*4\s*条任务/s);
    assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('${rows}'), row => row.innerText.replaceAll(/\\s+/g, ' ').trim())`),
      ['排队 1 / 4', '执行 1 / 4', '待核对 1 / 4', '失败 0 / 4', '其他明确状态 0 / 4', '未知 1 / 4']);
    assert(await evaluate(`Array.from(document.querySelectorAll('${rows}'), row => row.getBoundingClientRect().height).every(height => height === 36)`));
    assert.equal(await evaluate(`document.querySelector('${card}').getAnimations({ subtree: true }).length`), 0);
    await screenshot('review-107-task-distribution-wide.png');

    await focus(stage('排队'));
    await key('Enter', 13);
    assert.match(await contents(dialog), /排队任务.*12 月 2 日 10:30.*共 1 条/s);
    assert.deepEqual(await ids(), ['TASK-104']);
    await closeDetails(stage('排队'));
    await click(stage('其他明确状态'));
    assert.match(await contents(dialog), /已完成或已取消.*没有符合这个状态的任务/s);
    await closeDetails(stage('其他明确状态'));
    await click(stage('未知'));
    assert.match(await contents(dialog), /没有返回可识别状态/s);
    assert.deepEqual(await ids(), ['TASK-109']);
    await closeDetails(stage('未知'));

    await click('main button', '将 TASK-104 移入执行');
    assert.match(await contents(card), /12 月 2 日 10:31.*4\s*条任务/s);
    assert.match(await contents(stage('排队')), /0 \/ 4/);
    assert.match(await contents(stage('执行')), /2 \/ 4/);
    await settled();
    assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('${rows}'), row => {
      const track = row.lastElementChild, fill = track.firstElementChild;
      return [getComputedStyle(fill).transitionDuration, fill.getBoundingClientRect().width / track.getBoundingClientRect().width];
    })`), [['0.15s', 0], ['0.15s', 0.5], ['0.15s', 0.25], ['0.15s', 0], ['0.15s', 0], ['0.15s', 0.25]]);
    await screenshot('review-107-task-distribution-moved.png');
    await click(stage('执行'));
    assert.deepEqual(await ids(), ['TASK-104', 'TASK-105']);
    await closeDetails(stage('执行'));
    await click(stage('排队'));
    assert.match(await contents(dialog), /共 0 条.*没有符合这个状态的任务/s);
    assert.deepEqual(await ids(), []);
    await closeDetails(stage('排队'));
    const all = `${card} > button[aria-haspopup="dialog"]`;
    await click(all);
    assert.deepEqual(await ids(), ['TASK-104', 'TASK-105', 'TASK-107', 'TASK-109']);
    await closeDetails(all);

    await click(scopes, '缺少快照');
    assert.match(await contents(card), /暂无快照.*尚未取得项目任务快照/s);
    assert.equal(await evaluate(`document.querySelectorAll('${rows}').length`), 0);
    assert.equal(await evaluate(`document.querySelector('${all}')`), null);
    await screenshot('review-107-task-distribution-missing.png');
    await click(scopes, '任务快照');
    assert.match(await contents(stage('执行')), /2 \/ 4/);
    await click('.review-motion-control input');
    await openCase('#/086/stat-cards', '项目执行摘要');
    await openCase('#/107/stage-bars-card', '项目当前任务分布');
    await click('main button', '将 TASK-104 移入执行');
    assert.match(await contents(stage('执行')), /2 \/ 4/);
    assert.equal(await evaluate(`getComputedStyle(document.querySelector('${stage('执行')}').lastElementChild.firstElementChild).transitionDuration`), '0s');
    await click('.review-motion-control input');
  });

  await t.test('108 ranks tied, same-name and archived nodes by ID with the matching run scope', async () => {
    await resize(1280);
    await openCase('#/108/bar-list-card', '节点运行排行');
    const tabs = 'main [role="tab"]';
    const selected = `${tabs}[aria-selected="true"]`;
    const panel = 'main [role="tabpanel"]:not([hidden])';
    const rows = `${panel} li button`;
    const toggle = `${panel} button[aria-expanded]`;
    const firstNode = `${rows}[aria-label^="账单核对 · N-101"]`;
    const secondNode = `${rows}[aria-label^="账单核对 · N-102"]`;
    const archived = `${rows}[aria-label*="已归档"]`;
    const ranges = 'main [role="group"][aria-label="统计时间窗"] button';
    const visibleRows = () => evaluate(`document.querySelectorAll(${JSON.stringify(rows)}).length`);
    const runIds = () => evaluate(`Array.from(document.querySelectorAll('${dialog} li code'), code => code.textContent)`);

    assert.equal(await contents(selected), '全部运行');
    assert.equal(await visibleRows(), 6);
    assert.match(await contents(firstNode), /账单核对.*N-101.*4 次 · 26\.7%/s);
    assert.match(await contents(secondNode), /账单核对.*N-102.*4 次 · 26\.7%/s);
    assert.equal(await contents(toggle), '展开其余 2 项');
    assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('${rows}'), row => row.getBoundingClientRect().height)`), Array(6).fill(32));
    await screenshot('review-108-node-rank-wide.png');
    await focus(toggle);
    await key('Enter', 13);
    await hasFocus(toggle);
    assert.equal(await visibleRows(), 8);
    assert.equal(await contents(toggle), '收起');
    await settled();
    await screenshot('review-108-node-rank-expanded.png');
    await key('Enter', 13);
    assert.equal(await visibleRows(), 6);
    await hasFocus(toggle);

    await focus(selected);
    await key('ArrowRight', 39);
    await hasFocus(selected);
    assert.equal(await contents(selected), '失败运行');
    assert.equal(await visibleRows(), 3);
    assert.match(await contents(panel), /账单核对.*N-101.*3 次 · 37\.5%.*账单核对.*N-102.*3 次 · 37\.5%.*已归档.*2 次 · 25%/s);
    await key('Tab', 9);
    await hasFocus(firstNode);
    await key('Enter', 13);
    assert.match(await contents(dialog), /账单核对 · N-101.*12 月 2 日 09:00.*失败运行 · 3 次/s);
    assert.deepEqual(await runIds(), ['RUN-101', 'RUN-103', 'RUN-106']);
    await screenshot('review-108-node-rank-failed-detail.png');
    await closeDetails(firstNode);
    await click(secondNode);
    assert.deepEqual(await runIds(), ['RUN-202', 'RUN-205', 'RUN-208']);
    await closeDetails(secondNode);
    await click(archived);
    assert.match(await contents(dialog), /优惠券复核 · N-103（已归档）/);
    assert.deepEqual(await runIds(), ['RUN-301', 'RUN-307']);
    await closeDetails(archived);

    await resize(320, 900);
    await click(ranges, '12 月 1 日');
    assert.equal(await visibleRows(), 0);
    assert.match(await contents('main article'), /12 月 1 日 09:00.*12:00.*UTC\+08:00.*无匹配/s);
    await settled();
    await screenshot('review-108-node-rank-empty-320.png');
    await focus(selected);
    await key('ArrowLeft', 37);
    await hasFocus(selected);
    assert.equal(await contents(selected), '全部运行');
    assert.equal(await visibleRows(), 1);
    assert.match(await contents(panel), /异常通知.*1 次 · 100%/s);

    await click('.review-motion-control input');
    await click(ranges, '12 月 2 日');
    await click(toggle);
    assert.equal(await evaluate(`document.querySelector('${panel}').getAnimations({ subtree: true }).length`), 0);
    await focus('.review-toolbar select[aria-label="主题"]');
    await key('End', 35);
    await poll(() => evaluate('document.documentElement.dataset.theme === "violet"'));
    await screenshot('review-108-node-rank-violet-320.png');
    await key('Home', 36);
    await poll(() => evaluate('document.documentElement.dataset.theme === "dark"'));
    await click('.review-motion-control input');
  });

  assert.deepEqual(await effects(), originalEffects);
});
