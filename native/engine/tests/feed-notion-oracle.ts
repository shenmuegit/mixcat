import { FeedStore } from '../../../src/core/feed-store.js';
import { FeedCollections } from '../../../src/core/feed-collections.js';
import { FeedEngine } from '../../../src/core/feed-runtime.js';
import type { NativeClientOptions } from '../../../src/shared/types.js';

const [mode, root] = process.argv.slice(2);
const store = new FeedStore(root);
const collections = new FeedCollections(store);
const created = collections.create({ type: 'create_feed_collection', name: 'Notion oracle', instruction: 'Collect verified text', requestId: 'seed', input: { text: '' } });
const collection = collections.get(created.collectionId);
collection.queueHeld = true;
collections.save(collection);
let authorized = false;
let identityDenied = false;
const fixtureState: Record<string, any> = {};
const calls: { method: string; params: any }[] = [];
let native!: NativeClientOptions;
const makeEngine = (activeStore: FeedStore) => new FeedEngine({ store: activeStore, account: { credentials: async () => ({ accessToken: 'fixture', chatgptAccountId: 'fixture', chatgptPlanType: null }) } as any, executable: 'fixture', nativeFactory(options) {
  native = options;
  return {
    async connect() {}, async close() {}, respond() {}, reject() {},
    async rpc(method: string, params: any) {
      calls.push({ method, params });
      if (method === 'account/read') return { account: { email: 'fixture' } };
      if (method === 'mcpServer/oauth/login') return { authorizationUrl: 'https://mcp.notion.com/authorize?fixture=1', loginId: 'notion-login' };
      if (method === 'mcpServerStatus/list') return { data: [{ name: `mixcat_notion_${created.collectionId}`, authStatus: authorized ? 'oAuth' : 'notLoggedIn', tools: {} }], nextCursor: null };
      if (method === 'model/list') return { data: [{ model: 'fixture-model', displayName: 'Fixture', isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: '' }] }], nextCursor: null };
      if (method === 'skills/list' || method === 'hooks/list') return { data: [] };
      if (method === 'plugin/installed' || method === 'plugin/list') return { marketplaces: [], marketplaceLoadErrors: [] };
      if (method === 'windowsSandbox/readiness') return { status: 'ready' };
      if (method === 'thread/start' || method === 'thread/resume') return { thread: { id: params.config?.mcp_servers?.mixcat_feed ? 'business-thread' : Object.values(params.config?.mcp_servers ?? {}).some((server: any) => server.enabled_tools?.includes('notion-create-pages')) ? 'notion-writer' : 'notion-control' }, model: 'fixture-model', sandbox: { type: 'workspaceWrite' }, approvalPolicy: 'on-request' };
      if (method === 'turn/start') { native.onEvent({ method: 'turn/started', params: { threadId: params.threadId, turn: { id: 'business-turn' } } }); return { turn: { id: 'business-turn' } }; }
      if (method === 'mcpServer/tool/call') {
        if (!authorized || identityDenied) throw Error('Workspace unauthorized');
        if (params.tool === 'notion-get-self') return { structuredContent: { workspace: { id: params.threadId === 'notion-writer' ? fixtureState.writerWorkspace ?? fixtureState.workspace ?? 'workspace-a' : fixtureState.workspace ?? 'workspace-a', name: 'Team A' } } };
        if (params.tool === 'notion-search') return { structuredContent: { results: [{ id: 'child', title: 'Child & notes', url: 'https://www.notion.so/child' }] } };
        if (params.tool === 'notion-list-private-pages') return { structuredContent: params.arguments.cursor ? { results: [{ type: 'page', title: 'Root', url: 'https://www.notion.so/root' }] } : { results: [], nextCursor: 'opaque-page-2' } };
        if (params.tool === 'notion-list-shared-pages') return { structuredContent: { results: [{ type: 'database', url: 'https://www.notion.so/database' }] } };
        if (params.tool === 'notion-fetch') return { structuredContent: { id: params.arguments.id, title: 'Root', url: params.arguments.id, metadata: { type: fixtureState.parentType ?? 'page' }, text: fixtureState.text ?? '<content/>', truncated: fixtureState.truncated ?? false, unknown_block_count: fixtureState.unknown ?? 0 } };
        if (params.tool === 'notion-create-pages') {
          if (fixtureState.failure === 'transport') throw Error('Remote response lost');
          if (fixtureState.failure === 'rejected') return { isError: true, content: [{ type: 'text', text: '父页面没有编辑权限' }] };
          return { structuredContent: { pages: fixtureState.failure === 'malformed' ? [] : [{ id: '22222222-2222-2222-2222-222222222222', url: 'https://www.notion.so/22222222222222222222222222222222' }] } };
        }
        throw Error(`Unexpected Notion tool: ${params.tool}`);
      }
      return {};
    },
  };
} });
let engine = makeEngine(store);
await engine.init();
try {
  const cases: any[] = [];
  const checks: any[] = [];
  const capture = async (command: any) => {
    const state = { authorized, identityDenied, ...fixtureState };
    try { cases.push({ command, state, reply: (await engine.command(command)).notion }); }
    catch (error) { cases.push({ command, state, error: (error as Error).message }); }
  };
  const reopen = async () => { await engine.close(); engine = makeEngine(new FeedStore(root)); await engine.init(); };
  if (mode === 'callbacks') {
    const connect = { type: 'connect_feed_notion' as const, collectionId: created.collectionId };
    cases.push({ command: connect, state: { authorized, identityDenied }, reply: (await engine.command(connect)).notion });
    for (const loginId of ['stale-login', 'notion-login']) {
      const event = { method: 'mcpServer/oauthLogin/completed', params: { name: `mixcat_notion_${created.collectionId}`, loginId, success: false, error: 'timed out waiting for OAuth callback' } };
      native!.onEvent(event);
      await new Promise<void>(done => setImmediate(done));
      cases.push({ event, detail: (await engine.command({ type: 'get_feed_collection', collectionId: created.collectionId })).collection!.notionLogin });
    }
    const read = { type: 'read_feed_notion' as const, collectionId: created.collectionId };
    cases.push({ command: read, state: { authorized, identityDenied }, reply: (await engine.command(read)).notion });
    authorized = true;
    cases.push({ command: read, state: { authorized, identityDenied }, reply: (await engine.command(read)).notion });
    authorized = false;
    cases.push({ command: connect, state: { authorized, identityDenied }, reply: (await engine.command(connect)).notion });
    native!.onDisconnect('fixture connection closed');
    cases.push({ disconnected: true, detail: (await engine.command({ type: 'get_feed_collection', collectionId: created.collectionId })).collection!.notionLogin });
    await capture(connect); cases.at(-1).reconnected = true;
  } else if (mode === 'connection') {
  for (const type of ['read_feed_notion', 'connect_feed_notion', 'read_feed_notion'] as const) {
    const command = { type, collectionId: created.collectionId };
    cases.push({ command, state: { authorized, identityDenied }, reply: (await engine.command(command)).notion });
  }
  authorized = true;
  const command = { type: 'read_feed_notion' as const, collectionId: created.collectionId };
  cases.push({ command, state: { authorized, identityDenied }, reply: (await engine.command(command)).notion });
  identityDenied = true;
  try { await engine.command(command); throw Error('oracle accepted unauthorized identity'); }
  catch (error) { cases.push({ command, state: { authorized, identityDenied }, error: (error as Error).message }); }
  } else if (mode === 'directory') {
    await capture({ type: 'connect_feed_notion', collectionId: created.collectionId });
    authorized = true;
    await capture({ type: 'search_feed_notion', collectionId: created.collectionId, query: ' Child ' });
    await capture({ type: 'list_feed_notion_pages', collectionId: created.collectionId, section: 'private' });
    await capture({ type: 'list_feed_notion_pages', collectionId: created.collectionId, section: 'private', cursor: 'opaque-page-2' });
    await capture({ type: 'list_feed_notion_pages', collectionId: created.collectionId, section: 'shared' });
    fixtureState.text = [
      '<page url="https://www.notion.so/root">',
      '<ancestor-path><page url="https://www.notion.so/ancestor">Ancestor</page></ancestor-path>',
      '<properties>{"title":"literal <content>"}</properties>',
      '<content>',
      '<page url="https://www.notion.so/child">Child &amp; notes</page>',
      '<database inline="true" url="https://www.notion.so/child-db">Data &#x1F408;</database>',
      '<callout>', '```xml', '<page url="https://www.notion.so/example">Example</page>', '</content>', '```', '</callout>',
      '<details>', '\t~~~xml', '\t<page url="https://www.notion.so/indented-example">Example</page>', '\t~~~', '</details>',
      '````xml', '```', '<database url="https://www.notion.so/nested-example">Example</database>', '```', '````',
      '`First line', '<page url="https://www.notion.so/inline-example">Example</page>', 'Last line`',
      '``First ` line', '<database url="https://www.notion.so/inline-db">Example</database>', 'Last line``',
      '<mention url="https://www.notion.so/mention">First ` line', '<page url="https://www.notion.so/mention-example">Example</page>', 'Last line</mention>',
      '<mention url="https://www.notion.so/self-closing" />',
      '<callout>', '\t<page url="https://www.notion.so/nested-real">Real `title` &copy; \\*</page>', '</callout>',
      '<page url="https://www.notion.so/last?a=1&amp;b=2">Last</page>',
      '</content>', '</page>',
    ].join('\n');
    const children = { type: 'list_feed_notion_children', collectionId: created.collectionId, pageId: 'https://www.notion.so/root' };
    await capture(children);
    fixtureState.truncated = true; await capture(children); fixtureState.truncated = false;
    fixtureState.unknown = 1; await capture(children); fixtureState.unknown = 0;
    fixtureState.text = '<properties>missing content</properties>'; await capture(children);
    fixtureState.text = '<content/>'; await capture(children);
    if (cases[5].reply.pages.length !== 4 || !cases[6].error || !cases[7].error || !cases[8].error) throw Error('legacy directory fixture contract failed');
  } else if (mode === 'target') {
    await capture({ type: 'connect_feed_notion', collectionId: created.collectionId });
    authorized = true;
    const target = { type: 'set_feed_notion_target', collectionId: created.collectionId, workspaceId: 'workspace-a', pageId: 'https://www.notion.so/11111111111111111111111111111111', expectedRevision: 2, requestId: 'select-target' };
    await capture({ ...target, workspaceId: 'foreign-workspace', requestId: 'foreign-target' });
    await capture(target);
    await capture(target);
    await capture({ ...target, pageId: 'https://www.notion.so/changed' });
    fixtureState.workspace = 'workspace-b';
    await capture({ type: 'read_feed_notion', collectionId: created.collectionId });
    await capture({ ...target, expectedRevision: 3, requestId: 'changed-workspace' });
    const clear = { ...target, pageId: null, expectedRevision: 3, requestId: 'clear-target' };
    await capture(clear);
    await capture(clear);
    await capture({ ...target, expectedRevision: 3, requestId: 'stale-target' });
    await reopen(); await capture(target); cases.at(-1).resetRuntime = true;
    if (!cases[1].error || !cases[4].error || !cases[6].error || !cases[9].error || cases[10].reply.target?.workspace.id !== 'workspace-a') throw Error('legacy target fixture contract failed');
  } else if (mode === 'create') {
    await capture({ type: 'connect_feed_notion', collectionId: created.collectionId });
    authorized = true;
    const create = { type: 'create_feed_notion_page', collectionId: created.collectionId, workspaceId: 'workspace-a', parentPageId: 'https://www.notion.so/11111111111111111111111111111111', title: ' 新页面 ', expectedRevision: 2, requestId: 'create-success' };
    await capture(create);
    await capture({ ...create, title: '新页面' });
    await reopen(); await capture(create); cases.at(-1).resetRuntime = true;
    await capture({ ...create, workspaceId: 'foreign-workspace', requestId: 'foreign-create' });
    fixtureState.parentType = 'database'; await capture({ ...create, requestId: 'database-create' }); fixtureState.parentType = 'page';
    fixtureState.writerWorkspace = 'workspace-b'; await capture({ ...create, requestId: 'writer-workspace' }); delete fixtureState.writerWorkspace;
    await capture({ ...create, parentPageId: 'https://www.notion.so/no-uuid', requestId: 'invalid-parent' });
    await capture({ ...create, expectedRevision: 3, requestId: 'stale-create' });
    await capture({ ...create, title: '   ', requestId: 'blank-create' });
    await capture({ ...create, title: '长'.repeat(201), requestId: 'long-create' });
    for (const failure of ['rejected', 'transport', 'malformed']) {
      fixtureState.failure = failure;
      const command = { ...create, requestId: `${failure}-create` };
      await capture(command);
      await capture(command);
      await reopen(); await capture(command); cases.at(-1).resetRuntime = true;
    }
    delete fixtureState.failure;
    await capture({ ...create, requestId: 'confirmed-new-intent' });
    const writes = calls.filter(call => call.method === 'mcpServer/tool/call' && call.params.tool === 'notion-create-pages');
    if (writes.length !== 5 || cases.slice(4, 11).some(c => !c.error) || cases.slice(11, 20).some(c => !c.error)) throw Error('legacy creation fixture contract failed');
  } else if (mode === 'parameters') {
    await capture({ type: 'connect_feed_notion', collectionId: created.collectionId }); authorized = true;
    await capture({ type: 'search_feed_notion', collectionId: created.collectionId, query: '\uFEFF needle \uFEFF' });
    await capture({ type: 'search_feed_notion', collectionId: created.collectionId, query: '\u0085needle\u0085' });
    const create = { type: 'create_feed_notion_page', collectionId: created.collectionId, workspaceId: 'workspace-a', parentPageId: 'https://www.notion.so/11111111111111111111111111111111', title: '\uFEFF新页面\uFEFF', expectedRevision: 2, requestId: 'unicode-title' };
    await capture(create);
    await capture({ ...create, title: '🐈'.repeat(101), requestId: 'valid-unicode' });
    await capture({ type: 'search_feed_notion', collectionId: created.collectionId, query: '🐈'.repeat(101) });
    fixtureState.text = '<content>\n<page url="https://www.notion.so/trim">\uFEFFTrimmed\uFEFF</page>\n<page url="https://www.notion.so/literal">\u0085Literal\u0085</page>\n</content>';
    await capture({ type: 'list_feed_notion_children', collectionId: created.collectionId, pageId: 'parent' });
    for (const command of [
      { ...create, title: '\uFEFF   \uFEFF', requestId: 'blank-unicode' },
      { ...create, title: '🐈'.repeat(201), requestId: 'long-unicode' },
      { ...create, expectedRevision: 0, requestId: 'zero-revision' },
      { ...create, expectedRevision: 1.5, requestId: 'fraction-revision' },
      { ...create, expectedRevision: 9007199254740992, requestId: 'unsafe-revision' },
      { ...create, requestId: '../invalid' },
      { type: 'read_feed_notion', collectionId: created.collectionId, extra: true },
      { type: 'search_feed_notion', collectionId: created.collectionId, query: '🐈'.repeat(201) },
      { type: 'list_feed_notion_pages', collectionId: created.collectionId, section: 'private', cursor: null },
      { type: 'list_feed_notion_pages', collectionId: created.collectionId, section: 'private', cursor: '' },
      { type: 'list_feed_notion_pages', collectionId: created.collectionId, section: 'unknown' },
      { type: 'list_feed_notion_children', collectionId: created.collectionId, pageId: 'x'.repeat(2049) },
      { type: 'set_feed_notion_target', collectionId: created.collectionId, workspaceId: 'x'.repeat(201), pageId: null, expectedRevision: 2, requestId: 'long-workspace' },
      { type: 'read_feed_notion', collectionId: '../foreign' },
    ]) await capture(command);
    if (cases.slice(7).some(c => !c.error)) throw Error('legacy parameter fixture contract failed');
  } else if (mode === 'run') {
    await capture({ type: 'connect_feed_notion', collectionId: created.collectionId });
    authorized = true;
    await capture({ type: 'set_feed_notion_target', collectionId: created.collectionId, workspaceId: 'workspace-a', pageId: 'https://www.notion.so/11111111111111111111111111111111', expectedRevision: 2, requestId: 'run-target' });
    const initial = collections.run(created.runId); initial.status = 'cancelled'; collections.saveRun(initial);
    const enabled = collections.get(created.collectionId); enabled.queueHeld = false; collections.save(enabled);
    for (const phase of ['success', 'workspace', 'pending']) {
      let before: any;
      if (phase === 'workspace') fixtureState.workspace = 'workspace-b';
      if (phase === 'pending') {
        fixtureState.workspace = 'workspace-a'; identityDenied = true;
        const command = { type: 'connect_feed_notion' as const, collectionId: created.collectionId };
        before = { command, state: { authorized, identityDenied, ...fixtureState }, reply: (await engine.command(command)).notion };
      }
      const start = calls.length;
      const admission = (await engine.command({ type: 'run_feed_collection', collectionId: created.collectionId, input: { text: phase }, requestId: `run-${phase}` })).admission!;
      const run = collections.run(admission.runId);
      let current = run;
      for (let attempt = 0; attempt < 400 && !['running', 'failed'].includes(current.status); attempt++) { await new Promise(done => setTimeout(done, 5)); current = collections.run(run.id); }
      if (!['running', 'failed'].includes(current.status)) throw Error(`run oracle did not settle: ${JSON.stringify(current)}`);
      const phaseCalls = calls.slice(start);
      const business = phaseCalls.find(call => ['thread/start', 'thread/resume'].includes(call.method) && call.params.config?.mcp_servers?.mixcat_feed);
      const input = phaseCalls.find(call => call.method === 'turn/start')?.params.input.find((item: any) => item.type === 'text' && item.text.startsWith('本轮已选择的 Notion 保存位置：'));
      checks.push({ state: { authorized, identityDenied, ...fixtureState }, before, collection: collections.get(created.collectionId), error: current.error, config: business?.params.config.mcp_servers[`mixcat_notion_${created.collectionId}`], input, calls: phaseCalls.filter(call => ['mcpServer/tool/call', 'config/batchWrite', 'config/mcpServer/reload'].includes(call.method)) });
      if (current.status === 'running') { native.onEvent({ method: 'turn/completed', params: { threadId: current.threadId, turn: { id: current.turnId, status: 'completed', items: [] } } }); }
    }
    if (checks[0].error || !checks[0].input || !checks[1].error?.includes('工作区已变化') || !checks[2].error?.includes('请先完成')) throw Error('legacy run fixture contract failed');
  } else throw Error(`Unknown oracle mode: ${mode}`);
  process.stdout.write(JSON.stringify({ collection, cases, checks, calls }));
} finally { await engine.close(); }
