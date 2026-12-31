// Copied as "app-server" into the test project. Only the test controls completion.
async function serve() {
  const { createInterface } = await import('node:readline');
  const { appendFileSync, existsSync } = await import('node:fs');
  const write = message => process.stdout.write(JSON.stringify(message) + '\n');
  const notify = (method, params) => write({ method, params });
  let sequence = 0;
  let threadSeq = 0;
  let authenticated = false;
  let pendingCatalog;
  const active = new Map();
  const business = existsSync('business-session.mjs');
  const mcpSession = existsSync('mcp-session.mjs');
  const collaboration = business || mcpSession;
  const sessionDriver = collaboration ? await import(business ? './business-session.mjs' : './mcp-session.mjs') : null;
  const endpoints = new Map();
  const input = createInterface({ input: process.stdin });
  input.on('close', () => process.exit(0));
  input.on('line', line => {
    const { id, method, params, result } = JSON.parse(line);
    if (typeof id === 'string' && id.startsWith('user-question') && result) {
      appendFileSync('answers.jsonl', JSON.stringify(result) + '\n');
      notify('serverRequest/resolved', { requestId: id });
      if (pendingCatalog) {
        const finish = pendingCatalog;
        pendingCatalog = undefined;
        finish({ data: [], nextCursor: null });
      }
      return;
    }
    if (id === undefined || !method) return;
    const reply = result => write({ id, result });
    if (method === 'initialize') return reply({ userAgent: 'controlled/1', codexHome: process.env.CODEX_HOME });
    if (method === 'account/login/start') {
      authenticated = params.type === 'chatgptAuthTokens' && params.accessToken === 'fixture-access';
      return reply({ type: 'chatgptAuthTokens' });
    }
    if (method === 'account/read') return reply({ account: authenticated ? { type: 'chatgpt', planType: 'plus' } : null });
    if (method === 'model/list' && existsSync('ask-during-catalog') && !existsSync('answers.jsonl')) {
      pendingCatalog = reply;
      return write({ id: 'user-question', method: 'item/tool/requestUserInput', params: { questions: [{ id: 'selection', header: '选择', question: '继续？', options: null }] } });
    }
    if (method === 'model/list') return reply({ data: collaboration ? [{ model: 'fixture', displayName: '本机模型', isDefault: true }] : [], nextCursor: null });
    if (method === 'plugin/installed') return reply({ marketplaces: existsSync('with-plugin')
      ? [{ plugins: [{ id: 'review@local', name: 'review', installed: true, enabled: true }] }] : [] });
    if (['skills/list', 'hooks/list', 'mcpServerStatus/list'].includes(method)) return reply({ data: [], nextCursor: null });
    if (method === 'thread/items/list') {
      const sendHistory = () => reply({ data: [{ turnId: 'turn-existing', startedAtMs: 1796947200000, completedAtMs: 1796947201000,
        item: { type: 'agentMessage', id: 'history-item', text: '历史补齐' } }], nextCursor: null });
      if (!existsSync('hold-history')) return sendHistory();
      appendFileSync('history-pending', '1');
      const gate = setInterval(() => {
        if (existsSync('release-history')) { clearInterval(gate); sendHistory(); }
      }, 30);
      return;
    }
    if (method === 'thread/start' || method === 'thread/resume') {
      if (!authenticated) return write({ id, error: { code: -32000, message: 'Login required' } });
      const nextThreadId = () => {
        threadSeq += 1;
        return threadSeq === 1 ? 'thread-new' : `thread-new-${threadSeq}`;
      };
      const threadId = params.threadId ?? nextThreadId();
      if (params.config?.mcp_servers?.mixcat) {
        endpoints.set(threadId, params.config.mcp_servers.mixcat);
      }
      if (collaboration) {
        const endpoint = params.config.mcp_servers?.mixcat;
        if (!endpoint?.enabled || !endpoint?.required || !endpoint.http_headers?.Authorization) {
          return write({ id, error: { code: -32000, message: 'Missing MCP endpoint' } });
        }
        return reply({ thread: { id: threadId }, model: 'fixture' });
      }
      if (existsSync('hold-thread')) {
        appendFileSync('thread-pending', method);
        const gate = setInterval(() => {
          if (!existsSync('release-thread')) return;
          clearInterval(gate);
          reply({ thread: { id: threadId }, model: 'fixture' });
        }, 30);
        return;
      }
      return reply({ thread: { id: threadId }, model: 'fixture',
        cwd: process.cwd(), sandbox: { type: 'workspaceWrite' }, approvalPolicy: 'on-request' });
    }
    if (method === 'turn/interrupt') {
      appendFileSync('interrupt-seen', params.turnId + '\n');
      reply({});
      const turn = active.get(params.turnId);
      if (turn) turn('interrupted');
      return;
    }
    if (method === 'turn/steer') {
      appendFileSync('steering.jsonl', JSON.stringify(params) + '\n');
      if (existsSync('early-steer')) {
        notify('item/completed', { threadId: params.threadId, turnId: params.expectedTurnId, item: {
          type: 'userMessage', id: 'early-item', clientId: params.clientUserMessageId, content: params.input } });
        return setTimeout(() => reply({ turnId: 'wrong-turn' }), 300);
      }
      if (existsSync('reject-steer')) return write({ id, error: { code: -32602, message: 'controlled steer rejection' } });
      if (existsSync('mismatch-steer')) return reply({ turnId: 'stale-turn' });
      return reply({ turnId: params.expectedTurnId });
    }
    if (method === 'thread/read') {
      if (existsSync('hold-read')) {
        appendFileSync('checking-retry', '1');
        const gate = setInterval(() => {
          if (!existsSync('release-read')) return;
          clearInterval(gate);
          reply({ thread: { status: { type: 'idle' } } });
        }, 30);
        return;
      }
      return reply({ thread: { status: { type: existsSync('still-active') ? 'active' : 'idle' } } });
    }
    if (method !== 'turn/start') return reply({});
    if (existsSync('reject-first-turn')) return write({ id, error: { code: -32602, message: 'controlled start rejection' } });
    const threadId = params.threadId, turnId = 'turn-' + (++sequence);
    appendFileSync('turns.jsonl', JSON.stringify({ threadId, turnId, input: params.input }) + '\n');
    const turn = { id: turnId, status: 'inProgress', items: [] };
    notify('turn/started', { threadId, turn });
    if (existsSync('exit-before-reply')) return process.exit(3);
    if (business && turnId === 'turn-2') setTimeout(() => reply({ turn }), 500);
    else reply({ turn });
    if (existsSync('ask-user') || existsSync(`ask-user-${threadId}`)) {
      const qId = existsSync(`ask-user-${threadId}`) ? `user-question-${threadId}` : 'user-question';
      write({ id: qId, method: 'item/tool/requestUserInput', params: { threadId, turnId, questions: [{ id: 'selection', header: '选择', question: '继续？', options: null }] } });
    }
    if (collaboration) {
      const { run } = sessionDriver;
      run(endpoints.get(threadId), threadId, turnId, params.input, notify).catch(error => {
        appendFileSync('edge-failure', String(error?.stack ?? error?.message ?? error));
        notify('turn/completed', { threadId, turn: { ...turn, status: 'failed' } });
      });
      return;
    }
    if (existsSync('disconnect-native')) return setTimeout(() => process.exit(3), 200);
    const timer = setInterval(() => {
      if (existsSync('release-turn') || existsSync(`release-turn-${threadId}`) || existsSync(`release-turn-${turnId}`)) {
        finish('completed');
      }
    }, 30);
    function finish(status) {
      clearInterval(timer);
      active.delete(turnId);
      if (status === 'completed') {
        if (existsSync('report-plan')) {
          notify('turn/plan/updated', { threadId, turnId, plan: [{ step: 'Review', status: 'completed' }] });
        }
        const item = { id: 'output-' + turnId, type: 'agentMessage', text: '独立引擎执行完成' };
        notify('item/completed', { threadId, turnId, item });
      }
      notify('turn/completed', { threadId, turn: { ...turn, status } });
    }
    active.set(turnId, finish);
  });
}
serve().catch(error => { console.error(error); process.exitCode = 1; });
