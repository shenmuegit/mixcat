import { FeedStore } from '../../../src/core/feed-store.js';
import { FeedCollections } from '../../../src/core/feed-collections.js';
import { FeedService } from '../../../src/core/feed.js';
import { FeedEngine } from '../../../src/core/feed-runtime.js';
import { copyFileSync } from 'node:fs';
import { join } from 'node:path';

const [mode, root] = process.argv.slice(2);
const store = new FeedStore(root);
const entries = new FeedService(store);
const collections = new FeedCollections(store);
const created = collections.create({ type: 'create_feed_collection', name: '原始采集', instruction: '保留完整正文', requestId: 'seed', input: { text: '' } });
const collection = collections.get(created.collectionId);
collection.queueHeld = true;
collections.save(collection);
const reference = entries.saveResult('reference', { title: '引用原题', body: '引用正文', coverage: 'full' }, { kind: 'user' });
const agent = { kind: 'agent' as const, collectionId: created.collectionId, runId: created.runId, threadId: 'native-thread', turnId: 'native-turn', callId: 'save-result' };
const result = entries.saveResult('result', { title: 'Original Title', body: '# Full original\n\n完整原文与 Emoji 🐈', aiSummary: 'Summary Needle', coverage: 'partial', sourceUrl: 'https://EXAMPLE.org/path?q=1#fragment', referenceEntryIds: [reference.entryId] }, agent);
entries.mutate({ operation: 'setStarred', id: result.entryId, requestId: 'star', expectedRevision: 1, starred: true }, { kind: 'user' });
entries.mutate({ operation: 'saveNote', id: reference.entryId, requestId: 'note', expectedRevision: 1, note: 'personal Needle' }, { kind: 'user' });
let clock = '2026-03-11T03:00:00Z';
const engine = new FeedEngine({ store, account: { credentials: async () => null } as any, executable: 'unused', now: () => clock });
await engine.init();
let baseline: string | undefined;
try {
  if (mode === 'comparison') {
    collection.createdAt = '2026-03-05T14:00:00Z';
    collections.save(collection);
    const template = collections.run(created.runId);
    const record = (id: string, startedAt: string, changes: any = {}) => collections.saveRun({ ...template, id, startedAt, nativeStartedAt: startedAt, trigger: 'collect', status: 'completed', threadId: 'native-thread', turnId: `turn-${id}`, dispatchState: 'acknowledged', goalChecked: true, ...changes });
    record('legacy', '2026-03-05T12:00:00-05:00', { nativeStartedAt: undefined, dispatchState: undefined, completedAt: '2026-03-05T14:00:00-05:00' });
    record('legacy-cross', '2026-03-09T03:59:50Z', { nativeStartedAt: undefined, completedAt: '2026-03-09T04:01:00Z' });
    record('legacy-old', '2026-02-17T13:00:00Z', { nativeStartedAt: undefined, completedAt: '2026-02-17T14:00:00Z' });
    record('scheduled', '2026-03-09T03:59:00Z', { trigger: 'schedule' });
    record('manual', '2026-03-09T03:59:50Z', { nativeStartedAt: '2026-03-09T04:00:00Z', status: 'failed' });
    record('rerun', '2026-03-09T15:00:00Z');
    record('manual-message', '2026-03-09T17:00:00Z', { trigger: 'message' });
    const evidence = entries.saveResult('message-evidence', { title: '对话成果', body: '采集证据', coverage: 'full' }, { ...agent, runId: 'manual-message' });
    entries.mutate({ operation: 'delete', id: evidence.entryId, expectedRevision: 1, requestId: 'remove-evidence' }, { kind: 'user' });
    record('outside', '2026-03-02T04:59:00Z');
    record('chat', '2026-03-10T13:00:00Z', { trigger: 'message' });
    record('unconfirmed', '2026-03-10T13:00:00Z', { turnId: null, dispatchState: 'unknown', status: 'needs_reconciliation' });
    record('not-sent', '2026-03-10T13:00:00Z', { dispatchState: 'not_sent', status: 'failed' });
    record('steered', '2026-03-10T13:00:00Z', { status: 'steered' });
    record('bad-date', '2026-03-10');
    record('ahead', '2026-03-11T03:30:00Z');
    record('fall-dst', '2026-11-01T01:30:00-04:00');
    record('fall-dst-second', '2026-11-01T01:30:00-05:00');
    const cases: any[] = [];
    for (const [now, timeZone] of [
      ['2026-03-11T03:00:00Z', 'America/New_York'],
      ['2026-03-11T03:00:00Z', 'UTC'],
      ['2026-03-11T03:00:00Z', 'Asia/Shanghai'],
      ['2026-03-11T03:00:00Z', 'Pacific/Kiritimati'],
      ['2026-11-02T05:00:00Z', 'America/New_York'],
      ['2026-03-11T03:00:00Z', '+08:00'],
      ['2026-03-11T03:00:00Z', 'Invalid/Zone'],
    ]) {
      clock = now;
      const command = { type: 'get_feed_execution_comparison', timeZone } as const;
      try { cases.push({ now, command, reply: engine.readExecutionComparison(command) }); }
      catch (error) { cases.push({ now, command, error: (error as Error).message }); }
    }
    process.stdout.write(JSON.stringify({ cases }));
  } else if (mode === 'create-answer') {
    collections.historySave({ id: 'answer', collectionId: created.collectionId, runId: created.runId, threadId: 'native-thread', turnId: 'native-turn', itemId: 'message', source: 'assistant', text: '# 完整回答\n\n包含来源与原文 🐈', rawItem: { id: 'message', type: 'agentMessage' }, completed: true, createdAt: '2026-03-11T03:00:00Z', revision: 1, seq: 0 });
    collections.historySave({ id: 'incomplete', collectionId: created.collectionId, runId: created.runId, threadId: 'native-thread', turnId: 'other-turn', itemId: 'pending', source: 'assistant', text: '未完成', rawItem: { id: 'pending', type: 'agentMessage' }, completed: false, createdAt: '2026-03-11T03:00:00Z', revision: 1, seq: 0 });
    baseline = join(root, 'before.sqlite');
    store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    copyFileSync(join(root, '.runtime/client/feed/feed.sqlite'), baseline);
    const mutation = { operation: 'createText', requestId: 'new-text', input: { title: '手动资料', body: '第一行\r\n第二行 🐈', coverage: 'full', sourceUrl: 'https://EXAMPLE.org:443/a/../b?x=%2f&y=2#fragment', referenceEntryIds: [reference.entryId], publishedAt: '2026-03-11T03:00:00+08:00' } } as const;
    const answer = { operation: 'saveAnswer', collectionId: created.collectionId, conversationEntryId: 'answer', title: '保存的完整回答', requestId: 'save-answer' } as const;
    const cases: any[] = [];
    const capture = async (command: any) => {
      try { const { snapshot, ...reply } = await engine.command(command); cases.push({ command, reply }); return reply; }
      catch (error) { cases.push({ command, error: (error as Error).message }); return null; }
    };
    const saved = await capture({ type: 'update_feed_entry', mutation });
    await capture({ type: 'update_feed_entry', mutation });
    await capture({ type: 'update_feed_entry', mutation: { ...mutation, input: { ...mutation.input, body: '冲突正文' } } });
    await capture({ type: 'update_feed_entry', mutation: { ...mutation, requestId: 'separate-text' } });
    await capture({ type: 'update_feed_entry', mutation: { ...mutation, requestId: 'missing-ref', input: { ...mutation.input, referenceEntryIds: ['missing'] } } });
    await capture({ type: 'update_feed_entry', mutation: { ...mutation, requestId: 'bad-url', input: { ...mutation.input, sourceUrl: 'https://name:password@example.org' } } });
    await capture({ type: 'update_feed_entry', mutation: { ...mutation, requestId: 'bad-title', input: { ...mutation.input, title: '' } } });
    for (const [key, value] of [
      ['body', '中'.repeat(87382)], ['aiSummary', 'x'.repeat(131073)], ['coverage', 'invented'],
      ['publishedAt', '2026-02-30T00:00:00Z'], ['referenceEntryIds', [reference.entryId, reference.entryId]],
      ['firstCollectedAt', '2000-01-01'],
    ] as const) await capture({ type: 'update_feed_entry', mutation: { ...mutation, requestId: `bad-${key}`, input: { ...mutation.input, [key]: value } } });
    for (const [requestId, publishedAt] of [['ancient-text', '0000-01-01T00:00:00Z'], ['fraction-text', '2026-03-11T03:00:00.123456789012Z']]) {
      await capture({ type: 'update_feed_entry', mutation: { ...mutation, requestId, input: { ...mutation.input, publishedAt } } });
    }
    const savedAnswer = await capture({ type: 'update_feed_entry', mutation: answer });
    await capture({ type: 'update_feed_entry', mutation: answer });
    await capture({ type: 'search_feed_entries', query: {} });
    await capture({ type: 'update_feed_entry', mutation: { ...answer, requestId: 'incomplete-answer', conversationEntryId: 'incomplete' } });
    await capture({ type: 'update_feed_entry', mutation: { ...answer, requestId: 'foreign-answer', collectionId: 'other-collection' } });
    await capture({ type: 'search_feed_entries', query: { collectionId: created.collectionId } });
    await capture({ type: 'update_feed_entry', mutation: { operation: 'delete', id: saved!.receipt!.entryId, expectedRevision: 1, requestId: 'delete-created' } });
    await capture({ type: 'update_feed_entry', mutation });
    await capture({ type: 'update_feed_entry', mutation: { operation: 'delete', id: savedAnswer!.receipt!.entryId, expectedRevision: 1, requestId: 'delete-answer' } });
    await capture({ type: 'update_feed_entry', mutation: answer });
    process.stdout.write(JSON.stringify({ cases }));
  } else if (mode === 'flags-delete') {
    baseline = join(root, 'before.sqlite');
    store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    copyFileSync(join(root, '.runtime/client/feed/feed.sqlite'), baseline);
    const remove = { operation: 'delete', id: reference.entryId, expectedRevision: 2, requestId: 'remove-reference' } as const;
    const commands: any[] = [
      { type: 'update_feed_entry', mutation: { operation: 'setStarred', id: result.entryId, expectedRevision: 2, requestId: 'unstar', starred: false } },
      { type: 'update_feed_entry', mutation: { operation: 'setRead', id: result.entryId, expectedRevision: 3, requestId: 'read', read: true } },
      { type: 'search_feed_entries', query: { view: 'unread' } },
      { type: 'update_feed_entry', mutation: { operation: 'setRead', id: result.entryId, expectedRevision: 4, requestId: 'unread', read: false } },
      { type: 'update_feed_entry', mutation: remove },
      { type: 'update_feed_entry', mutation: remove },
      { type: 'get_feed_entry', entryId: result.entryId },
      { type: 'get_feed_entry', entryId: reference.entryId },
      { type: 'update_feed_entry', mutation: { ...remove, requestId: 'stale-delete' } },
      { type: 'update_feed_entry', mutation: { operation: 'setStarred', id: result.entryId, expectedRevision: 5, requestId: 'stale-star', starred: true } },
      { type: 'update_feed_entry', mutation: { operation: 'setRead', id: result.entryId, expectedRevision: 6, requestId: 'bad-read', read: 'true' } },
      { type: 'search_feed_entries', query: {} },
    ];
    const cases: any[] = [];
    for (const command of commands) {
      try { const { snapshot, ...reply } = await engine.command(command); cases.push({ command, reply }); }
      catch (error) { cases.push({ command, error: (error as Error).message }); }
    }
    process.stdout.write(JSON.stringify({ cases }));
  } else if (mode === 'receipts') {
    const numeric = { expectedRevision: 1, tiny: 1e-7, wide: 1e20, ordered: { '10': 'ten', '2': 'two', '\ue000': 1, '🐈': 2 } };
    entries.request('numeric', numeric, { kind: 'user' }, () => ({ proof: 'typescript' }));
    baseline = join(root, 'before.sqlite');
    store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    copyFileSync(join(root, '.runtime/client/feed/feed.sqlite'), baseline);
    const input = { operation: 'externalIntent', collectionId: created.collectionId, expectedRevision: 1 };
    const user = { kind: 'user' } as const;
    const commands: any[] = [
      { action: 'request', requestId: 'numeric', input: numeric, actor: user, response: { proof: 'must-not-replace' } },
      { action: 'request', requestId: 'pending', input, actor: user, response: { phase: 'unknown' } },
      { action: 'check', requestId: 'pending', input },
      { action: 'complete', requestId: 'pending', input, response: { phase: 'completed', value: 42 } },
      { action: 'request', requestId: 'pending', input, actor: user, response: { phase: 'unexpected-replay' } },
      { action: 'complete', requestId: 'pending', input: { ...input, expectedRevision: 2 }, response: {} },
      { action: 'complete', requestId: 'unreserved', input, response: {} },
      { action: 'request', requestId: 'native-receipt', input, actor: agent, response: { accepted: true } },
      { action: 'request', requestId: 'native-receipt', input, actor: { ...agent, callId: 'retry-call' }, response: { accepted: false } },
      { action: 'request', requestId: 'native-receipt', input, actor: { ...agent, threadId: 'forged-thread' }, response: {} },
    ];
    const cases: any[] = [];
    for (const command of commands) {
      try {
        let reply;
        if (command.action === 'complete') reply = entries.completeUserRequest(command.requestId, command.input, command.response);
        else if (command.action === 'check') { entries.checkUserRequest(command.requestId, command.input); reply = null; }
        else reply = entries.request(command.requestId, command.input, command.actor, () => command.response);
        cases.push({ command, reply });
      } catch (error) { cases.push({ command, error: (error as Error).message }); }
    }
    process.stdout.write(JSON.stringify({ cases }));
  } else if (mode === 'reads') {
    const legacy = collections.create({ type: 'create_feed_collection', name: '旧版任务', instruction: '', requestId: 'legacy-collection', input: { text: '' } });
    const legacyValue: any = collections.get(legacy.collectionId);
    legacyValue.queueHeld = true;
    for (const key of ['schedule', 'scheduleRevision', 'scheduleCoverageStart', 'nextDueAt', 'sourcePreferences']) delete legacyValue[key];
    collections.save(legacyValue);
    const template = collections.run(created.runId);
    collections.saveRun({ ...template, id: 'failed-run', status: 'failed' });
    collections.saveRun({ ...template, id: 'completed-run', status: 'completed', goalChecked: true });
    collections.saveRun({ ...template, id: 'active-run', status: 'needs_reconciliation', turnId: 'uncertain-turn' });
    entries.saveResult('markdown', { title: 'Markdown 摘要', body: '# 标题\n\n**重点**与[链接](https://example.org) &amp; `x < y`\n\n空白\ufeff分隔\u0085保留\n\n| A | B |\n| - | - |\n| C | D |\n\n<aside>隐藏 HTML</aside>', coverage: 'full' }, agent);
    for (const reason of ['first', 'second', 'third']) store.db.prepare('INSERT INTO feed_source_failures(run_id,body) VALUES(?,?)').run(created.runId, JSON.stringify({ actor: agent, url: 'https://example.org', reason, createdAt: '2026-03-11T03:00:00Z' }));
    const commands: any[] = [
      { type: 'list_feed_collections', limit: 1 },
      { type: 'get_feed_collection', collectionId: created.collectionId },
      { type: 'get_feed_collection', collectionId: legacy.collectionId },
      { type: 'list_feed_failures', collectionId: created.collectionId, runId: created.runId, limit: 1 },
    ];
    const cases: any[] = [];
    for (const command of commands) { const reply = await engine.command(command); cases.push({ command, reply }); }
    for (const command of [
      { type: 'list_feed_collections', limit: 2, cursor: cases[0].reply.collectionPage.nextCursor },
      { type: 'list_feed_failures', collectionId: created.collectionId, runId: created.runId, cursor: cases[3].reply.failures.nextCursor, limit: 2 },
      { type: 'get_feed_collection', collectionId: 'missing' },
      { type: 'list_feed_failures', collectionId: legacy.collectionId, runId: created.runId },
      { type: 'list_feed_collections', cursor: cases[3].reply.failures.nextCursor },
      { type: 'get_feed_entry', entryId: result.entryId, discoveryCursor: 'not-json' },
      { type: 'get_feed_entry', entryId: result.entryId, discoveryCursor: cases[3].reply.failures.nextCursor },
    ]) {
      try { const reply = await engine.command(command as any); cases.push({ command, reply }); }
      catch (error) { cases.push({ command, error: (error as Error).message }); }
    }
    process.stdout.write(JSON.stringify({ cases }));
  } else if (mode === 'note') {
    baseline = join(root, 'before.sqlite');
    store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    copyFileSync(join(root, '.runtime/client/feed/feed.sqlite'), baseline);
    const mutation = { operation: 'saveNote', id: reference.entryId, expectedRevision: 2, requestId: 'new-note', note: '修订备注 🐈' } as const;
    const commands: any[] = [
      { type: 'update_feed_entry', mutation },
      { type: 'update_feed_entry', mutation },
      { type: 'update_feed_entry', mutation: { ...mutation, note: '相同请求不同内容' } },
      { type: 'update_feed_entry', mutation: { ...mutation, requestId: 'stale-note' } },
      { type: 'get_feed_entry', entryId: reference.entryId },
    ];
    const cases: any[] = [];
    for (const command of commands) {
      try { const { snapshot, ...reply } = await engine.command(command); cases.push({ command, reply }); }
      catch (error) { cases.push({ command, error: (error as Error).message }); }
    }
    process.stdout.write(JSON.stringify({ cases }));
  } else {
  if (mode !== 'search') throw Error(`Unknown oracle mode: ${mode}`);
  const commands: any[] = [
    { type: 'search_feed_entries', query: {} },
    { type: 'search_feed_entries', query: { text: 'needle', limit: 1 } },
    { type: 'search_feed_entries', query: { view: 'saved' } },
    { type: 'search_feed_entries', query: { collectionId: 'manual' } },
    { type: 'search_feed_entries', query: { collectionId: created.collectionId } },
    { type: 'search_feed_entries', query: { text: 'absent' } },
  ];
  const cases: any[] = [];
  for (const command of commands) {
    const { snapshot, ...reply } = await engine.command(command);
    cases.push({ command, reply });
  }
  const cursor = cases[1].reply.entries.nextCursor;
  const next = { type: 'search_feed_entries', query: { text: 'needle', limit: 2, cursor } } as const;
  const { snapshot, ...reply } = await engine.command(next);
  cases.push({ command: next, reply });
  for (const command of [
    { type: 'search_feed_entries', query: { text: 'other', cursor } },
    { type: 'search_feed_entries', query: { cursor: 'not-json' } },
    { type: 'search_feed_entries', query: { view: 'bad' } },
    { type: 'search_feed_entries', query: { limit: 0 } },
    { type: 'search_feed_entries', query: { limit: null } },
    { type: 'search_feed_entries', query: { extra: true } },
  ]) {
    try { await engine.command(command as any); throw Error('oracle accepted invalid command'); }
    catch (error) { cases.push({ command, error: String((error as Error).message) }); }
  }
  process.stdout.write(JSON.stringify({ cases }));
  }
} finally {
  await engine.close();
  if (baseline) copyFileSync(baseline, join(root, '.runtime/client/feed/feed.sqlite'));
}
