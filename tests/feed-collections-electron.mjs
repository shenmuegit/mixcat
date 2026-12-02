import test from 'node:test';
import assert from 'node:assert/strict';
import { openFeedFixture, reloadFeed, createCollection, openCollection, saveResult } from './feed-electron-fixture.mjs';
import { accountFixture } from './account-fixture.ts';

test('renderer reload keeps an admitted collection without reviving unsent input', async t => {
  const f = await openFeedFixture(t);
  await f.click('.feed-workspace button', '新建采集');
  await f.fill('[aria-label="采集需求"]', '已接收的目标');
  f.rejectCommitted(c => c.type === 'create_feed_collection'); await f.click('.feed-new form button', '发送');
  await f.poll(() => f.evaluate('document.body.textContent.includes("确认丢失")'));
  await f.fill('[aria-label="采集需求"]', '下一份未发送目标');
  await reloadFeed(f); await f.click('.feed-workspace button', '新建采集');
  await f.poll(() => f.evaluate('document.querySelector("[aria-label=采集需求]")?.value===""'));
  assert.equal(await f.evaluate('document.querySelector(".feed-send").getAttribute("aria-label")'), '发送');
  await openCollection(f, '已接收的目标');
  assert.equal((await f.engine.command({ type: 'feed_snapshot' })).feed.snapshot.collections.length, 1);
  const collectionId = (await f.engine.command({ type: 'feed_snapshot' })).feed.snapshot.collections[0].id;
  await f.poll(async () => (await f.engine.command({ type: 'list_feed_runs', collectionId })).feed.runs.items[0].status === 'completed');
  assert.deepEqual((await f.engine.command({ type: 'list_feed_runs', collectionId })).feed.runs.items.map(run => run.inputSnapshot.text), ['已接收的目标']);
  assert.equal(await f.evaluate('document.querySelector(".feed-collection")?.textContent.includes("需要登录 Codex")'), false);
});
test('independent current inputs and immutable retry consume only the submitted version', async t => {
  const f = await openFeedFixture(t), a = await createCollection(f, '任务 A'); await createCollection(f, '任务 B');
  await openCollection(f, '任务 A'); await f.fill('[aria-label="继续沟通目标"]', 'A 独立草稿');
  await openCollection(f, '任务 B'); await f.fill('[aria-label="继续沟通目标"]', 'B 独立草稿');
  await openCollection(f, '任务 A'); assert.equal(await f.evaluate('document.querySelector("[aria-label=继续沟通目标]").value'), 'A 独立草稿');
  f.rejectCommitted(c => c.type === 'send_feed_message'); await f.click('.feed-message-form button', '发送'); await f.poll(() => f.evaluate('document.querySelector(".feed-message-form [role=status]")?.textContent.includes("回执尚未确认")'));
  await f.fill('[aria-label="继续沟通目标"]', 'A 新编辑'); await openCollection(f, '任务 B');
  await openCollection(f, '任务 A'); await f.click('.feed-message-form button', '重试原消息');
  await f.poll(() => f.evaluate('document.querySelector(".feed-send")?.getAttribute("aria-label")==="发送"'));
  assert.equal((await f.engine.command({ type: 'list_feed_runs', collectionId: a.collectionId })).feed.runs.items.filter(run => run.inputSnapshot.text === 'A 独立草稿').length, 1);
  assert.equal(await f.evaluate('document.querySelector("[aria-label=继续沟通目标]").value'), 'A 新编辑');
  await openCollection(f, '任务 B'); assert.equal(await f.evaluate('document.querySelector("[aria-label=继续沟通目标]").value'), 'B 独立草稿');
});
test('late message acknowledgement after remount preserves newer edits', async t => {
  const f = await openFeedFixture(t); await createCollection(f, '重开对话'); await openCollection(f, '重开对话');
  await f.fill('[aria-label="继续沟通目标"]', '已发送'); const held = f.hold(c => c.type === 'send_feed_message'); await f.click('.feed-message-form button', '发送'); await held.arrived;
  await f.click('.feed-collection>header button', '返回信息流'); await openCollection(f, '重开对话');
  assert.equal(await f.evaluate(`document.querySelector('.feed-send').disabled && document.querySelector('.feed-send').textContent`), '发送中…');
  await f.fill('[aria-label="继续沟通目标"]', '重开的新消息'); held.release();
  await f.poll(() => f.evaluate('document.querySelector(".feed-send")?.getAttribute("aria-label")==="发送"'));
  assert.equal(await f.evaluate('document.querySelector("[aria-label=继续沟通目标]").value'), '重开的新消息');
  const second = f.hold(c => c.type === 'send_feed_message');
  await f.click('.feed-send'); await second.arrived;
  await f.click('.feed-collection>header button', '返回信息流'); await openCollection(f, '重开对话');
  await f.fill('[aria-label="继续沟通目标"]', '');
  second.release();
  await f.poll(() => f.evaluate(`document.querySelector('.feed-send').disabled && document.querySelector('.feed-send').textContent==='发送'`));
  await f.fill('[aria-label="继续沟通目标"]', '下一条消息');
  assert.equal(await f.evaluate(`document.querySelector('.feed-send').disabled`), false);
  const third = f.hold(c => c.type === 'send_feed_message');
  f.rejectCommitted(c => c.type === 'send_feed_message');
  await f.click('.feed-send'); await third.arrived;
  await f.click('.feed-collection>header button', '返回信息流'); await openCollection(f, '重开对话');
  third.release();
  await f.poll(() => f.evaluate(`document.querySelector('.feed-send').textContent==='重试原消息'`));
  await f.click('.feed-message-form summary', '错误详情');
  assert(await f.evaluate(`document.querySelector('.feed-message-form details[open]').innerText.includes('已提交但确认丢失')`));
});
test('result and conversation page depth survive an unrelated saved entry update during pagination', async t => {
  const f = await openFeedFixture(t), a = await createCollection(f, '分页采集');
  await f.engine.command({ type: 'stop_feed_run', runId: a.runId, requestId: 'hold-pages' });
  const collections = f.engine.feed.collections;
  f.engine.feed.service.store.transaction(() => { for (let i = 0; i < 65; i++) {
    collections.enqueue(a.collectionId, { text: `历史问题 ${i}` }, 'message', `history-${i}`);
    saveResult(f, a, `结果 ${i}`, `完整正文 ${i}`);
  } }); f.engine.feed.changed(); await openCollection(f, '分页采集');
  await f.poll(() => f.evaluate('document.querySelectorAll(".feed-result").length===50'));
  await f.click('.feed-results-trigger');
  const held = f.hold(c => c.type === 'list_feed_results' && !!c.cursor); await f.click('.feed-result-list button', '加载更多结果'); await held.arrived;
  const refreshed = f.hold(c => c.type === 'list_feed_results' && !c.cursor);
  await f.engine.command({ type: 'update_feed_entry', mutation: { operation: 'createText', input: { title: 'Standalone', body: 'Unrelated durable update', coverage: 'full' }, requestId: 'page-push' } });
  await refreshed.arrived; refreshed.release(); held.release();
  await f.poll(() => f.evaluate('document.querySelectorAll(".feed-transcript .feed-result").length===65'));
  await f.click('[aria-label="关闭执行结果"]');
  await f.click('.feed-conversation button', '加载更早对话'); await f.poll(() => f.evaluate('document.querySelectorAll(".feed-message").length===66'));
  await f.fill('[aria-label="继续沟通目标"]', '保留分页');
  assert.equal(await f.evaluate('document.querySelectorAll(".feed-result").length'), 65);
  assert.equal(await f.evaluate('document.querySelectorAll(".feed-message").length'), 66);
});

test('collection paging keeps errors at the original control and anchors earlier messages', async t => {
  const pageReads = [];
  const f = await openFeedFixture(t, {
    onCommand(command) { pageReads.push({ type: command.type, cursor: command.cursor }); },
  });
  const admission = await createCollection(f, '采集分页验收');
  await f.engine.command({ type: 'stop_feed_run', runId: admission.runId, requestId: 'hold-collection-paging' });
  await f.engine.command({ type: 'continue_feed_queue', collectionId: admission.collectionId, requestId: 'resume-collection-paging' });
  const collections = f.engine.feed.collections;
  f.engine.feed.service.store.transaction(() => {
    for (let index = 0; index < 105; index++) {
      const activityTurn = index >= 40 && index <= 70 ? 'paging-turn' : index <= 5 ? 'single-tool-turn' : null;
      collections.historySave({
        id: `page-message-${index}`, seq: 0, collectionId: admission.collectionId, runId: admission.runId,
        threadId: null, turnId: activityTurn, itemId: null, source: 'assistant',
        ...(activityTurn ? { rawItem: {
          type: 'commandExecution', command: `整理来源 ${index}`, status: 'completed',
          ...(activityTurn === 'single-tool-turn' ? { entries: Array.from({ length: 32 }, (_, row) => `原始记录 ${row}`) } : {}),
        } } : {}),
        text: activityTurn === 'single-tool-turn' ? `来源 ${index} 的详细记录\n`.repeat(32) : `已保存的采集对话 ${index}`,
        createdAt: new Date(1793260800000 + index).toISOString(), completed: true, revision: 1,
      });
      saveResult(f, admission, `已保存的采集成果 ${index}`, `第 ${index} 条成果的完整正文`);
    }
  });
  f.engine.feed.changed();
  await openCollection(f, '采集分页验收');
  const history = '.feed-transcript > .feed-page-control:first-child button';
  const results = '.feed-result-list > .feed-page-control:last-child button';
  const pageButton = selector => JSON.stringify(selector);
  const enter = async () => {
    for (const type of ['keyDown', 'keyUp']) {
      await f.rpc('Input.dispatchKeyEvent', {
        type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, ...(type === 'keyDown' ? { text: '\r' } : {}),
      });
    }
  };
  const focus = async selector => assert(await f.evaluate(`(() => {
    const button = document.querySelector(${pageButton(selector)});
    button.focus({ preventScroll: true });
    return button === document.activeElement;
  })()`), `could not focus ${selector}`);
  const firstOnScreen = () => f.evaluate(`(() => {
    const viewport = document.querySelector('.feed-conversation-history').getBoundingClientRect();
    const first = [...document.querySelectorAll('.feed-transcript > [data-feed-item]')]
      .find(row => {const box = row.getBoundingClientRect(); return box.bottom > viewport.top && box.top < viewport.bottom;});
    return first && { id: first.dataset.feedItem, offset: first.getBoundingClientRect().top - viewport.top };
  })()`);
  await f.poll(() => f.evaluate('document.querySelectorAll(".feed-message").length === 50'));
  assert(await f.evaluate(`!!document.querySelector(${pageButton(history)})`), 'history paging belongs at the top');
  assert.equal(await f.evaluate('document.querySelector(".feed-transcript").innerText.includes("加载更多结果")'), false);
  await f.evaluate('document.documentElement.dataset.theme = "dark"; document.querySelector(".feed-conversation-history").scrollTop = 0');
  await f.evaluate(`new Promise(resolve => requestAnimationFrame(() => {
    const transitions = document.getAnimations().filter(animation => animation instanceof CSSTransition);
    Promise.allSettled(transitions.map(transition => transition.finished)).then(resolve);
  }))`);
  await f.screenshot('paging-history.png');
  await f.evaluate('document.querySelector(".feed-conversation-history").scrollTop = 175');
  await f.poll(() => f.evaluate('document.querySelector(".feed-conversation-history").scrollTop === 175'));
  async function failOnce(selector, commandType, reason) {
    const match = command => command.type === commandType && !!command.cursor;
    const gate = f.hold(match, { before: true });
    f.rejectNext(match, reason);
    const index = pageReads.length;
    await focus(selector); await enter();
    await gate.arrived.catch(error => { throw new Error(`${commandType} did not read the next page`, { cause: error }); });
    await f.poll(() => f.evaluate(`document.activeElement === document.querySelector(${pageButton(selector)}) &&
      document.activeElement.textContent === "正在加载…" && document.activeElement.getAttribute("aria-disabled") === "true"`));
    await enter();
    const cursorReads = pageReads.slice(index).filter(read => read.type === commandType && read.cursor);
    assert.equal(cursorReads.length, 1);
    gate.release();
    await f.poll(() => f.evaluate(`document.activeElement === document.querySelector(${pageButton(selector)}) &&
      document.activeElement.parentElement.querySelector('[role="alert"]')?.textContent.includes(${JSON.stringify(reason)})`));
    return cursorReads[0].cursor;
  }
  const failedHistoryCursor = await failOnce(history, 'read_feed_history', '更早的对话暂时不可读取');
  assert.equal(await f.evaluate('document.querySelectorAll(".feed-message").length'), 50);
  await f.evaluate(`(() => {
    const scroll = document.querySelector('.feed-conversation-history');
    const group = scroll.querySelector('.feed-activity-group');
    group.open = true;
    const list = group.querySelector('.feed-activity-list');
    list.querySelector('.native-tool').open = true;
    list.scrollTop = 24;
    scroll.scrollTop += group.getBoundingClientRect().top - scroll.getBoundingClientRect().top + 40;
  })()`);
  const toolViewport = () => f.evaluate(`(() => {
    const list = document.querySelector('.feed-activity-group[open] .feed-activity-list');
    if (!list) return null;
    const bounds = list.getBoundingClientRect();
    const row = [...list.children].find(child => child.getBoundingClientRect().bottom > bounds.top);
    return { id: row.dataset.feedItem, offset: row.getBoundingClientRect().top - bounds.top, open: row.querySelector('.native-tool').open };
  })()`);
  const toolBefore = await toolViewport();
  assert(toolBefore?.open, 'the first visible tool is expanded before prepending');
  const anchor = await firstOnScreen();
  assert(anchor && anchor.offset < 0, 'the tool group header is above the reading position');
  const retryHistoryIndex = pageReads.length;
  await enter();
  await f.poll(() => f.evaluate('document.querySelectorAll(".feed-message").length === 100'));
  assert.deepEqual(pageReads.slice(retryHistoryIndex).filter(read => read.type === 'read_feed_history').map(read => read.cursor), [failedHistoryCursor]);
  const toolAfter = await toolViewport();
  assert.equal(toolAfter?.id, toolBefore.id);
  assert(toolAfter?.open && Math.abs(toolAfter.offset - toolBefore.offset) <= 1, 'the expanded tool and its inner reading position are preserved');
  const restored = await firstOnScreen();
  assert.equal(restored?.id, anchor.id);
  assert(Math.abs(restored.offset - anchor.offset) <= 1, 'the same record retains its vertical offset');
  await f.evaluate(`(() => {
    const scroll = document.querySelector('.feed-conversation-history');
    const row = scroll.querySelector('.feed-transcript > [data-feed-item="page-message-5"]');
    const detail = row.querySelector('.native-tool');
    detail.open = true;
    detail.querySelector('.native-output').scrollTop = 56;
    const raw = detail.querySelector('.feed-activity-record');
    raw.open = true;
    raw.querySelector('.native-output').scrollTop = 32;
    scroll.scrollTop += row.getBoundingClientRect().top - scroll.getBoundingClientRect().top + 300;
  })()`);
  const standalonePosition = await firstOnScreen();
  assert.equal(standalonePosition.id, 'page-message-5');
  assert(standalonePosition.offset < -240);
  await focus(history); await enter();
  await f.poll(() => f.evaluate('document.querySelectorAll(".feed-message").length === 106'));
  assert.equal(await f.evaluate('document.activeElement === document.querySelector(".feed-conversation-history")'), true);
  assert(await f.evaluate(`(() => {
    const row = document.querySelector('.feed-activity-group[open] [data-feed-item="page-message-5"]');
    const tool = row?.querySelector('.native-tool[open]');
    const raw = tool?.querySelector('.feed-activity-record[open]');
    if (!raw) return false;
    const readingWindow = document.querySelector('.feed-conversation-history').getBoundingClientRect();
    const list = row.closest('.feed-activity-list').getBoundingClientRect();
    const box = row.getBoundingClientRect();
    const visibleHeight = Math.min(readingWindow.bottom, list.bottom, box.bottom) - Math.max(readingWindow.top, list.top, box.top);
    return visibleHeight > 0 && tool.querySelector('.native-output').scrollTop === 56
      && raw.querySelector('.native-output').scrollTop === 32;
  })()`), 'a deeply scrolled standalone tool stays visible and keeps both expanded records');
  assert.equal(await f.evaluate('new Set([...document.querySelectorAll(".feed-message")].map(row => row.dataset.feedItem)).size'), 106);
  await f.screenshot('paging-history-end-focus.png');

  await f.click('.feed-results-trigger');
  await f.poll(() => f.evaluate(`document.querySelector(${pageButton(results)})?.textContent === "加载更多结果"`));
  const failedResultsCursor = await failOnce(results, 'list_feed_results', '更多成果暂时不可读取');
  assert.equal(await f.evaluate('document.querySelectorAll(".feed-result-list [data-result-id]").length'), 50);
  assert.equal(await f.evaluate('document.querySelector(".feed-result-list [role=alert]").textContent'), '更多成果暂时不可读取');
  await f.evaluate('const list = document.querySelector(".feed-result-list"); list.scrollTop = list.scrollHeight;');
  await f.screenshot('paging-results-retry.png');
  const retryResultsIndex = pageReads.length;
  await enter();
  await f.poll(() => f.evaluate('document.querySelectorAll(".feed-result-list [data-result-id]").length === 100'));
  assert.deepEqual(pageReads.slice(retryResultsIndex).filter(read => read.type === 'list_feed_results').map(read => read.cursor), [failedResultsCursor]);
  await focus(results); await enter();
  await f.poll(() => f.evaluate('document.querySelectorAll(".feed-result-list [data-result-id]").length === 105'));
  assert.equal(await f.evaluate('document.activeElement === document.querySelector(".feed-result-list")'), true);
  assert.equal(await f.evaluate('new Set([...document.querySelectorAll(".feed-result-list [data-result-id]")].map(row => row.dataset.resultId)).size'), 105);
  await f.screenshot('paging-results-end-focus.png');
});

test('finishing a page keeps any focus the user moved while waiting', async t => {
  const f = await openFeedFixture(t);
  const admission = await createCollection(f, '末页键盘验收');
  for (let index = 0; index < 51; index++) saveResult(f, admission, `核对结果 ${index + 1}`);
  f.engine.feed.changed();
  await openCollection(f, '末页键盘验收');
  await f.click('.feed-results-trigger');
  const gate = f.hold(command => command.type === 'list_feed_results' && !!command.cursor);
  const next = '.feed-result-list .feed-page-control button';
  await f.click(next);
  await gate.arrived;
  const current = '.feed-result-list [data-result-id]';
  await f.evaluate(`document.querySelector('${current}').focus()`);
  const id = await f.evaluate('document.activeElement.dataset.resultId');
  assert.ok(id);
  gate.release();
  await f.poll(() => f.evaluate(`document.querySelectorAll('${current}').length === 51 && !document.querySelector('${next}')`));
  assert.equal(await f.evaluate('document.activeElement.dataset.resultId'), id);
});

test('late result body response cannot cross collection navigation', async t => {
  const f = await openFeedFixture(t), a = await createCollection(f, '结果 A'), b = await createCollection(f, '结果 B');
  const entry = saveResult(f, a, 'A 独立结果', '只能属于 A'); saveResult(f, b, 'B 独立结果', '只能属于 B'); f.engine.feed.changed();
  const held = f.hold(c => c.type === 'get_feed_entry' && c.entryId === entry.entryId); await openCollection(f, '结果 A'); await held.arrived;
  await openCollection(f, '结果 B'); await f.poll(() => f.evaluate('document.querySelector(".feed-results")?.textContent.includes("只能属于 B")')); held.release();
  await f.fill('[aria-label="继续沟通目标"]', 'B 新消息'); assert.equal(await f.evaluate('document.querySelector(".feed-results").textContent.includes("只能属于 A")'), false);
});
test('native pushes without durable revision preserve request ownership, conversation separation and detail fencing', async t => {
 const account=accountFixture(),clients=[];let thread=0,turn=0;
 const f=await openFeedFixture(t,{accountFactory:account.factory,nativeFactory(options){const client={options,calls:[],replies:[]};clients.push(client);return {async connect(){},async close(){},respond(id,result){client.replies.push({id,result});},reject(){},async rpc(method,params){client.calls.push({method,params});if(method==='account/read')return {account:{email:'fixture'}};if(method==='model/list')return {data:[{model:'fixture-model',displayName:'Fixture',isDefault:true,defaultReasoningEffort:'medium',supportedReasoningEfforts:[{reasoningEffort:'medium',description:''}]}],nextCursor:null};if(method==='skills/list'||method==='hooks/list')return {data:[]};if(method==='plugin/installed'||method==='plugin/list')return {marketplaces:[],marketplaceLoadErrors:[]};if(method==='mcpServerStatus/list')return {data:[],nextCursor:null};if(method==='windowsSandbox/readiness')return {status:'notConfigured'};if(method==='thread/start'||method==='thread/resume')return {thread:{id:params.threadId??`thread-${++thread}`},model:'fixture-model',sandbox:{type:'workspaceWrite'},approvalPolicy:'on-request'};if(method==='turn/start'){const id=`turn-${++turn}`;options.onEvent({method:'turn/started',params:{threadId:params.threadId,turn:{id}}});return {turn:{id}};}if(method==='thread/items/list')return {data:[],nextCursor:null};return {};}};}});
 const admissions = [];
 for (const name of ['原生任务 A', '原生任务 B']) {
   await f.click('.feed-workspace button', '新建采集'); await f.fill('[aria-label="采集需求"]', name); await f.click('.feed-new form button', '发送');
   await f.poll(() => f.evaluate(`document.querySelector('.feed-collection h2')?.textContent===${JSON.stringify(name)}`));
   const c = (await f.engine.command({ type: 'feed_snapshot' })).feed.snapshot.collections.find(c => c.name === name);
   const run = (await f.engine.command({ type: 'list_feed_runs', collectionId: c.id })).feed.runs.items[0];
   assert.equal(run.trigger, 'message'); assert.equal(run.inputSnapshot.text, name); admissions.push({ collectionId: c.id, runId: run.id });
   await f.click('.feed-collection>header button', '返回信息流');
 }
 const [a, b] = admissions;
 await f.poll(async () => (await f.engine.command({ type: 'get_feed_collection', collectionId: b.collectionId })).feed.collection.activeRun?.status === 'running', 400);
 await openCollection(f, '原生任务 A');
 const runtime = f.engine.feed.runtimes.get(a.collectionId), run = (await f.engine.command({ type: 'get_feed_collection', collectionId: a.collectionId })).feed.collection.activeRun;
 const stable = f.engine.feed.snapshot(), request = { id: 'fixture-approval', method: 'item/commandExecution/requestApproval', params: { threadId: run.threadId, turnId: run.turnId, command: '读取公开来源' } };
 runtime.requests.set('fixture-key', request); runtime.requestRuns.set(request, run.id); f.engine.feed.changed(); assert.equal(f.engine.feed.snapshot().revision, stable.revision);
 await f.poll(() => f.evaluate('document.querySelector(".native-request")?.textContent.includes("读取公开来源")'));
 await f.click('.feed-collection>header button', '返回信息流');
 await f.poll(() => f.evaluate(`document.querySelector('.feed-card[aria-label="原生任务 A"] .feed-card-status')?.textContent==="需要你处理"`));
 await openCollection(f, '原生任务 A');
 const held = f.hold(c => c.type === 'get_feed_collection' && c.collectionId === a.collectionId); f.engine.feed.changed(); await held.arrived;
 await openCollection(f, '原生任务 B'); held.release(); assert.equal(await f.evaluate('document.querySelector(".feed-collection h2").textContent'), '原生任务 B');
 assert.equal(await f.evaluate('!!document.querySelector(".native-request")'), false);
 f.emitFeed({ ...stable, generation: stable.generation - 1, revision: 999999, storageError: 'stale notification must be ignored' }); await openCollection(f, '原生任务 A');
 assert.equal(await f.evaluate('document.body.textContent.includes("stale notification must be ignored")'), false);
 await f.click('.native-request button', '批准这次操作'); await f.poll(() => f.evaluate('!document.querySelector(".native-request")')); assert(clients.some(c => c.replies.some(reply => reply.id === 'fixture-approval')));
 const client = clients.find(c => c.calls.some(call => call.method === 'turn/start' && call.params.threadId === run.threadId));
 client.options.onEvent({ method: 'item/completed', params: { threadId: run.threadId, turnId: run.turnId, item: { id: 'answer', type: 'agentMessage', text: '**普通助手回答**\n[危险](javascript:alert(1))' } } });
 await f.poll(() => f.evaluate('document.querySelector(".feed-conversation")?.textContent.includes("普通助手回答")'));
 assert.equal(await f.evaluate('[...document.querySelectorAll(".feed-results")].some(e=>e.textContent.includes("普通助手回答"))'), false);
 assert.equal(await f.evaluate('!!document.querySelector(".feed-conversation a[href^=javascript]")'), false);
 assert.equal((await f.engine.command({ type: 'list_feed_results', collectionId: a.collectionId })).feed.results.items.length, 0);
 await f.engine.command({ type: 'send_feed_message', collectionId: a.collectionId, requestId: 'status-queued', input: { text: '继续执行' } });
 await f.click('.feed-collection>header button', '返回信息流');
 await f.poll(() => f.evaluate(`document.querySelector('.feed-card[aria-label="原生任务 A"] .feed-card-status')?.textContent==="执行中"`));
 assert.equal((await f.engine.command({ type: 'list_feed_collections' })).feed.collectionPage.items.find(c => c.id === a.collectionId).latestRun.status, 'queued');
 await openCollection(f, '原生任务 A');
 client.options.onEvent({ method: 'turn/completed', params: { threadId: run.threadId, turn: { id: run.turnId, status: 'failed', error: { message: '旧执行失败，重试后可恢复' }, items: [] } } });
 await f.poll(() => f.evaluate('document.querySelector(".feed-collection")?.textContent.includes("旧执行失败，重试后可恢复")'));
 await f.poll(async () => (await f.engine.command({ type: 'get_feed_collection', collectionId: a.collectionId })).feed.collection.activeRun?.status === 'running', 400);
 const retry = (await f.engine.command({ type: 'get_feed_collection', collectionId: a.collectionId })).feed.collection.activeRun;
 client.options.onEvent({ method: 'turn/completed', params: { threadId: retry.threadId, turn: { id: retry.turnId, status: 'completed', items: [] } } });
 await f.poll(() => f.evaluate('!document.querySelector(".feed-collection")?.textContent.includes("旧执行失败，重试后可恢复")'));
 assert.equal((await f.engine.command({ type: 'list_feed_runs', collectionId: a.collectionId })).feed.runs.items.find(r => r.id === run.id).error, '旧执行失败，重试后可恢复');
 await f.click('.feed-collection>header button', '返回信息流');
 await f.poll(() => f.evaluate(`document.querySelector('.feed-card[aria-label="原生任务 A"] .feed-card-status')?.textContent==="尚未设置定时"`));
 await openCollection(f, '原生任务 A');
 await f.engine.command({ type: 'send_feed_message', collectionId: a.collectionId, requestId: 'status-next', input: { text: '下一次执行' } });
 await f.poll(async () => (await f.engine.command({ type: 'get_feed_collection', collectionId: a.collectionId })).feed.collection.activeRun?.status === 'running', 400);
 await f.click('.feed-collection button', '停止本次运行');
 await f.poll(async () => clients.some(c => c.calls.some(call => call.method === 'turn/interrupt')));
});
