// Copied as "app-server" into the test project. Only the test controls completion.
async function serve() {
  const { createInterface } = await import('node:readline');
  const { appendFileSync, existsSync } = await import('node:fs');
  const write = message => process.stdout.write(JSON.stringify(message) + '\n');
  const notify = (method, params) => write({ method, params });
  let sequence = 0;
  let authenticated = false;
  const active = new Map();
  const collaboration = existsSync('enable-edge-test');
  const edgeTest = collaboration ? await import('./edge-session.mjs') : null;
  const endpoints = new Map();
  const input = createInterface({ input: process.stdin });
  input.on('close', () => process.exit(0));
  input.on('line', line => {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined || !method) return;
    const reply = result => write({ id, result });
    if (method === 'initialize') return reply({ userAgent: 'controlled/1', codexHome: process.env.CODEX_HOME });
    if (method === 'account/login/start') {
      authenticated = params.type === 'chatgptAuthTokens' && params.accessToken === 'fixture-access';
      return reply({ type: 'chatgptAuthTokens' });
    }
    if (method === 'account/read') return reply({ account: authenticated ? { type: 'chatgpt', planType: 'plus' } : null });
    if (method === 'model/list') return reply({data: [], nextCursor: null});
    if (method === 'thread/start' || method === 'thread/resume') {
      if (!authenticated) return write({id, error: {code: -32000, message: 'Login required'}});
      if (collaboration) {
        const endpoint = params.config.mcp_servers?.mixcat;
        if (!endpoint?.enabled || !endpoint?.required || !endpoint.http_headers?.Authorization) {
          return write({id, error: {code: -32000, message: 'Missing MCP endpoint'}});
        }
        const threadId = params.threadId ?? 'thread-new';
        endpoints.set(threadId, endpoint);
        return reply({thread:{id:threadId},model:'fixture'});
      }
      if (existsSync('hold-thread')) {
        appendFileSync('thread-pending', method);
        const gate = setInterval(() => {
          if (!existsSync('release-thread')) return;
          clearInterval(gate);
          reply({ thread: { id: params.threadId ?? 'thread-new' }, model: 'fixture' });
        }, 30);
        return;
      }
      return reply({ thread: { id: params.threadId ?? 'thread-new' }, model: 'fixture',
        cwd: process.cwd(), sandbox: { type: 'workspaceWrite' }, approvalPolicy: 'on-request' });
    }
    if (method === 'turn/interrupt') {
      reply({});
      const turn = active.get(params.turnId);
      if (turn) turn('interrupted');
      return;
    }
    if (method !== 'turn/start') return reply({});
    const threadId = params.threadId, turnId = 'turn-' + (++sequence);
    appendFileSync('turns.jsonl', JSON.stringify({threadId, turnId, input: params.input}) + '\n');
    const turn = { id: turnId, status: 'inProgress', items: [] };
    notify('turn/started', {threadId, turn});
    if (existsSync('exit-before-reply')) return process.exit(3);
    reply({turn});
    if (collaboration) {
      const { run } = edgeTest;
      run(endpoints.get(threadId), threadId, turnId, params.input, notify).catch(error => {
        appendFileSync('edge-failure', String(error.message));
        notify('turn/completed', {threadId, turn: {...turn,status:'failed'}});
      });
      return;
    }
    if (existsSync('disconnect-native')) return setTimeout(() => process.exit(3), 200);
    const timer = setInterval(() => {
      if (existsSync('release-turn')) finish('completed');
    }, 30);
    function finish(status) {
      clearInterval(timer);
      active.delete(turnId);
      if (status === 'completed') {
        const item = { id: 'output-' + turnId, type: 'agentMessage', text: '独立引擎执行完成' };
        notify('item/completed', {threadId, turnId, item});
      }
      notify('turn/completed', {threadId, turn: {...turn, status}});
    }
    active.set(turnId, finish);
  });
}
serve().catch(error => { console.error(error); process.exitCode = 1; });
