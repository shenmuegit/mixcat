// Copied as "acp" into test projects to act as a controlled ACP v1 stdio agent.
async function serve() {
  const { createInterface } = await import('node:readline');
  const { appendFileSync, existsSync, unlinkSync, writeFileSync } = await import('node:fs');
  const { setTimeout: delay } = await import('node:timers/promises');
  const assert = (await import('node:assert/strict')).default;

  const write = message => process.stdout.write(JSON.stringify(message) + '\n');
  const notify = (method, params) => write({ jsonrpc: '2.0', method, params });
  const sendUpdate = (sessionId, update) => notify('session/update', { sessionId, update });

  let sessionSeq = 0;
  let permSeq = 0;
  const sessions = new Map();
  const pendingPermissions = new Map();

  function buildConfigOptions(session) {
    return [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: session.model,
        options: [
          { value: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
          { value: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
        ],
      },
      {
        id: 'thought_level',
        name: 'Thought Level',
        category: 'thought_level',
        type: 'select',
        currentValue: session.thoughtLevel,
        options: [
          { value: 'low', name: 'Low', description: '快速响应' },
          { value: 'medium', name: 'Medium', description: '平衡思考' },
          { value: 'high', name: 'High', description: '深度推理' },
        ],
      },
    ];
  }

  function requestPermission(sessionId, title, command) {
    const reqId = `acp-perm-${++permSeq}`;
    return new Promise(resolve => {
      pendingPermissions.set(reqId, resolve);
      write({
        jsonrpc: '2.0',
        id: reqId,
        method: 'session/request_permission',
        params: {
          sessionId,
          toolCall: {
            toolCallId: `perm-tool-${permSeq}`,
            title,
            kind: 'execute',
            status: 'pending',
            rawInput: command,
          },
          options: [
            { optionId: 'allow-once', name: '允许本次操作', kind: 'allow_once' },
            { optionId: 'reject-once', name: '拒绝', kind: 'reject_once' },
          ],
        },
      });
    });
  }

  async function waitForFile(path, session) {
    const deadline = Date.now() + 25000;
    while (!existsSync(path)) {
      if (session.cancelled) return false;
      if (Date.now() >= deadline) throw new Error(`Missing controlled ACP step: ${path}`);
      await delay(20);
    }
    return true;
  }

  async function runSessionMcpTest(session, prompt) {
    const server = session.mcpServers.find(entry => entry.type === 'http');
    assert(server && server.url, 'ACP session must receive Mixcat Streamable HTTP MCP server');
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
    for (const header of server.headers ?? []) headers[header.name] = header.value;
    assert(headers.Authorization && headers.Authorization.startsWith('Bearer '), 'MCP server must include Bearer token');

    let seq = 0;
    async function mcpRpc(method, params) {
      const response = await fetch(server.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, params }),
        signal: AbortSignal.timeout(10000),
      });
      assert.equal(response.status, 200);
      const body = await response.json();
      assert(!body.error, `Unexpected MCP JSON-RPC error: ${JSON.stringify(body.error)}`);
      return body.result;
    }

    // Intentionally send NO Codex _meta headers to verify gateway identity binding.
    const call = (name, args) => mcpRpc('tools/call', { name, arguments: args });

    const { tools } = await mcpRpc('tools/list', {});
    const toolNames = tools.map(tool => tool.name);
    assert.deepEqual(toolNames, [
      'get_project_context',
      'read_history',
      'request_review',
      'get_review',
      'search_project_items',
      'get_project_item',
      'update_project_item',
    ]);
    assert(!toolNames.some(name => name.startsWith('edge_')));
    assert(!toolNames.some(name => ['send_message', 'handoff', 'complete_task', 'update_workflow', 'get_delivery'].includes(name)));

    const deadline = Date.now() + 10000;
    let context;
    while (!(context = await call('get_project_context', {})).structuredContent?.task) {
      if (Date.now() > deadline) throw new Error('ACP turn was not bound in MCP gateway');
      await delay(20);
    }
    assert.equal(context.structuredContent.session.id, 'default-session');

    const promptText = JSON.stringify(prompt);
    if (session.promptCount === 1) {
      const issueArgs = {
        request_id: 'acp-issue-1',
        operation: 'create',
        kind: 'issue',
        title: 'ACP 创建的 Issue',
        body: '无 _meta 绑定校验',
      };
      const created = await call('update_project_item', issueArgs);
      assert(created.structuredContent?.receipt?.accepted, `update_project_item rejected: ${JSON.stringify(created)}`);
      const itemId = created.structuredContent.receipt.itemId;
      const replay = await call('update_project_item', issueArgs);
      assert.deepEqual(replay.structuredContent, created.structuredContent);
      const conflict = await call('update_project_item', { ...issueArgs, title: '不同标题' });
      assert(conflict.isError, 'Conflicting request_id payload must fail');

      const reviewArgs = {
        request_id: 'acp-review-1',
        kind: 'review',
        review_key: 'acp-gate',
        title: 'ACP 核对请求',
        content: { summary: '请核对 ACP 成果' },
        item_ids: [itemId],
      };
      const reviewResp = await call('request_review', reviewArgs);
      assert(reviewResp.structuredContent?.accepted, `request_review rejected: ${JSON.stringify(reviewResp)}`);
      const reviewReplay = await call('request_review', reviewArgs);
      assert.deepEqual(reviewReplay.structuredContent, reviewResp.structuredContent);
      const detail = await call('get_review', { request_id: 'acp-review-1' });
      assert.equal(detail.structuredContent.status, 'pending');
      assert.equal(detail.structuredContent.reviewKey, 'acp-gate');

      writeFileSync(
        'acp-session-mcp-receipt.json',
        JSON.stringify({
          itemId,
          reviewId: reviewResp.structuredContent.review_id,
        })
      );
      sendUpdate(session.id, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'ACP 已提交单会话核对请求' },
      });
    } else {
      assert(promptText.includes('同意 ACP 方案'), `Continuation ACP prompt missing decision: ${promptText}`);
      const detail = await call('get_review', { request_id: 'acp-review-1' });
      assert.equal(detail.structuredContent.status, 'approved');
      sendUpdate(session.id, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'ACP 核对通过并完成续接' },
      });
    }
  }

  async function runFeedCollection(session, prompt) {
    const server = session.mcpServers.find(entry => entry.type === 'http');
    assert(server && server.url, 'ACP feed session must receive Mixcat Streamable HTTP MCP server');
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
    for (const header of server.headers ?? []) headers[header.name] = header.value;
    assert(headers.Authorization && headers.Authorization.startsWith('Bearer '), 'Feed MCP server must include Bearer token');

    let seq = 0;
    async function mcpRpc(method, params) {
      const response = await fetch(server.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, params }),
        signal: AbortSignal.timeout(10000),
      });
      assert.equal(response.status, 200);
      const body = await response.json();
      assert(!body.error, `Unexpected Feed MCP JSON-RPC error: ${JSON.stringify(body.error)}`);
      return body.result;
    }

    const { tools } = await mcpRpc('tools/list', {});
    assert(tools.some(tool => tool.name === 'save_feed_result'), 'Feed MCP must expose save_feed_result');

    // Intentionally send NO Codex _meta headers to verify single-run bearer + SQLite active-run binding.
    const args = {
      requestId: `acp-feed-req-${session.promptCount}`,
      body: `Antigravity 信息流采集正文 #${session.promptCount}\n\n来源：ACP 实测；输入：${JSON.stringify(prompt).slice(0, 60)}`,
      aiSummary: 'Antigravity 采集摘要',
      sourceUrl: 'https://example.com/antigravity-feed',
      coverage: 'full',
    };
    const first = await mcpRpc('tools/call', { name: 'save_feed_result', arguments: args });
    assert(!first.isError, `save_feed_result failed: ${JSON.stringify(first)}`);
    const receipt = JSON.parse(first.content[0].text);
    assert.equal(receipt.accepted, true);
    assert.equal(receipt.outcome, 'new');

    const replay = await mcpRpc('tools/call', { name: 'save_feed_result', arguments: args });
    assert(!replay.isError, `save_feed_result replay failed: ${JSON.stringify(replay)}`);
    assert.deepEqual(JSON.parse(replay.content[0].text), receipt);

    const conflict = await mcpRpc('tools/call', {
      name: 'save_feed_result',
      arguments: { ...args, body: '不同的冲突正文' },
    });
    assert.equal(conflict.isError, true, 'Conflicting save_feed_result requestId must fail');

    sendUpdate(session.id, {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'Antigravity 正在整理采集结果…' },
    });

    if (existsSync('ask-acp-permission')) {
      const permReply = await requestPermission(session.id, '允许采集检查命令？', 'echo feed-acp');
      appendFileSync('acp-permissions.jsonl', JSON.stringify(permReply) + '\n');
    }

    if (existsSync('hold-acp-turn')) {
      appendFileSync('acp-turn-held', session.id + '\n');
      const raced = await Promise.race([
        session.cancelPromise,
        waitForFile('release-acp-turn', session).then(ok => (ok ? 'released' : 'cancelled')),
      ]);
      if (raced === 'cancelled' || session.cancelled) {
        return 'cancelled';
      }
    }

    sendUpdate(session.id, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: `Antigravity 信息流已完成采集 #${session.promptCount}` },
    });
    return 'end_turn';
  }

  async function handlePrompt(id, params) {
    const sessionId = params.sessionId;
    const session = sessions.get(sessionId);
    if (!session) {
      return write({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown ACP session ${sessionId}` } });
    }
    if (session.inFlight) {
      appendFileSync('acp-steers.jsonl', JSON.stringify({ sessionId, prompt: params.prompt }) + '\n');
      return write({ jsonrpc: '2.0', id, result: { stopReason: 'steered' } });
    }
    session.inFlight = true;
    session.cancelled = false;
    session.promptCount += 1;
    appendFileSync('acp-prompts.jsonl', JSON.stringify({
      sessionId,
      model: session.model,
      thoughtLevel: session.thoughtLevel,
      prompt: params.prompt,
    }) + '\n');

    let finishPrompt;
    const cancelPromise = new Promise(resolve => { finishPrompt = resolve; });
    session.cancelPromise = cancelPromise;
    session.cancelCurrent = () => {
      session.cancelled = true;
      finishPrompt('cancelled');
    };

    try {
      if (existsSync('enable-acp-session-mcp-test')) {
        await runSessionMcpTest(session, params.prompt);
        session.inFlight = false;
        session.cancelCurrent = null;
        return write({ jsonrpc: '2.0', id, result: { stopReason: session.cancelled ? 'cancelled' : 'end_turn' } });
      }
      if (existsSync('enable-acp-feed-test')) {
        const stopReason = await runFeedCollection(session, params.prompt);
        session.inFlight = false;
        session.cancelCurrent = null;
        return write({ jsonrpc: '2.0', id, result: { stopReason } });
      }

      sendUpdate(sessionId, {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: '正在分析任务需求…' },
      });
      sendUpdate(sessionId, {
        sessionUpdate: 'plan',
        entries: [
          { content: '检查输入', status: 'completed' },
          { content: '生成结果', status: 'in_progress' },
        ],
      });
      sendUpdate(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: `cmd-${session.promptCount}`,
        title: 'echo acp-ok',
        kind: 'execute',
        status: 'in_progress',
      });
      sendUpdate(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: `cmd-${session.promptCount}`,
        kind: 'execute',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'acp-ok' } }],
      });

      let suffix = '';
      if (existsSync('ask-acp-permission')) {
        const permReply = await requestPermission(sessionId, '允许执行检查命令？', 'echo acp-ok');
        appendFileSync('acp-permissions.jsonl', JSON.stringify(permReply) + '\n');
        const outcome = permReply?.outcome?.outcome;
        if (outcome === 'cancelled' || session.cancelled) {
          session.inFlight = false;
          session.cancelCurrent = null;
          return write({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
        }
        suffix = permReply?.outcome?.optionId === 'allow-once' ? '（已获批执行）' : '（用户拒绝操作）';
      }

      if (existsSync('hold-acp-turn')) {
        appendFileSync('acp-turn-held', sessionId + '\n');
        const raced = await Promise.race([
          cancelPromise,
          waitForFile('release-acp-turn', session).then(ok => (ok ? 'released' : 'cancelled')),
        ]);
        if (raced === 'cancelled' || session.cancelled) {
          session.inFlight = false;
          session.cancelCurrent = null;
          return write({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
        }
      }

      sendUpdate(sessionId, {
        sessionUpdate: 'plan',
        entries: [
          { content: '检查输入', status: 'completed' },
          { content: '生成结果', status: 'completed' },
        ],
      });
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Antigravity ' },
      });
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `执行完成${suffix}` },
      });
      session.inFlight = false;
      session.cancelCurrent = null;
      write({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    } catch (error) {
      session.inFlight = false;
      session.cancelCurrent = null;
      appendFileSync('acp-mcp-failure', String(error?.stack ?? error) + '\n');
      write({ jsonrpc: '2.0', id, error: { code: -32001, message: String(error?.message ?? error) } });
    }
  }

  const input = createInterface({ input: process.stdin });
  input.on('close', () => process.exit(0));
  input.on('line', line => {
    if (!line.trim()) return;
    const message = JSON.parse(line);
    if (!message.method && message.id !== undefined && pendingPermissions.has(message.id)) {
      const resolve = pendingPermissions.get(message.id);
      pendingPermissions.delete(message.id);
      resolve(message.result ?? { outcome: { outcome: 'cancelled' } });
      return;
    }
    const { id, method, params = {} } = message;
    if (method === 'session/cancel') {
      appendFileSync('acp-cancelled.jsonl', JSON.stringify(params) + '\n');
      const session = sessions.get(params.sessionId);
      if (session?.cancelCurrent) session.cancelCurrent();
      return;
    }
    if (id === undefined || !method) return;
    const reply = result => write({ jsonrpc: '2.0', id, result });

    if (method === 'initialize') {
      const useLoad = existsSync('use-session-load');
      return reply({
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: useLoad,
          promptCapabilities: { image: true },
          sessionCapabilities: useLoad ? { systemPrompt: {} } : { resume: {}, systemPrompt: {} },
        },
        authMethods: [{ id: 'gemini-api-key', name: 'Gemini API Key' }],
        agentInfo: { name: 'antigravity-fixture', version: '1.0.0-fixture' },
      });
    }
    if (method === 'authenticate') {
      appendFileSync('acp-events.jsonl', JSON.stringify({ method, params }) + '\n');
      return reply({});
    }
    if (method === 'session/new') {
      const sessionId = `acp-session-${++sessionSeq}`;
      const session = {
        id: sessionId,
        model: 'gemini-2.5-flash',
        thoughtLevel: 'medium',
        mcpServers: params.mcpServers ?? [],
        systemPrompt: params.systemPrompt ?? null,
        promptCount: 0,
        cancelled: false,
        cancelCurrent: null,
      };
      sessions.set(sessionId, session);
      appendFileSync('acp-events.jsonl', JSON.stringify({ method, sessionId, hasSystemPrompt: !!params.systemPrompt, mcpCount: session.mcpServers.length }) + '\n');
      return reply({ sessionId, configOptions: buildConfigOptions(session) });
    }
    if (method === 'session/resume') {
      const sessionId = params.sessionId;
      let session = sessions.get(sessionId);
      if (!session) {
        session = {
          id: sessionId,
          model: 'gemini-2.5-flash',
          thoughtLevel: 'medium',
          mcpServers: params.mcpServers ?? [],
          systemPrompt: params.systemPrompt ?? null,
          promptCount: 0,
          cancelled: false,
          cancelCurrent: null,
        };
        sessions.set(sessionId, session);
      } else {
        session.mcpServers = params.mcpServers ?? [];
      }
      appendFileSync('acp-events.jsonl', JSON.stringify({ method, sessionId, mcpCount: session.mcpServers.length }) + '\n');
      return reply({ configOptions: buildConfigOptions(session) });
    }
    if (method === 'session/load') {
      const sessionId = params.sessionId;
      if (existsSync('fail-session-load-once')) {
        unlinkSync('fail-session-load-once');
        appendFileSync('acp-events.jsonl', JSON.stringify({ method, sessionId, failed: true }) + '\n');
        return write({ jsonrpc: '2.0', id, error: { code: -32002, message: 'Transient session/load failure' } });
      }
      const session = {
        id: sessionId,
        model: 'gemini-2.5-flash',
        thoughtLevel: 'medium',
        mcpServers: params.mcpServers ?? [],
        systemPrompt: params.systemPrompt ?? null,
        promptCount: 0,
        cancelled: false,
        cancelCurrent: null,
      };
      sessions.set(sessionId, session);
      // Emit a historical replay chunk during session/load to verify loading_history filters it out.
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'replayed-during-load' },
      });
      appendFileSync('acp-events.jsonl', JSON.stringify({ method, sessionId, mcpCount: session.mcpServers.length }) + '\n');
      return reply({ configOptions: buildConfigOptions(session) });
    }
    if (method === 'session/set_config_option') {
      const session = sessions.get(params.sessionId);
      if (!session) {
        return write({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Unknown session' } });
      }
      if (params.configId === 'model') session.model = params.value;
      if (params.configId === 'thought_level') session.thoughtLevel = params.value;
      appendFileSync('acp-events.jsonl', JSON.stringify({ method, params }) + '\n');
      return reply({ configOptions: buildConfigOptions(session) });
    }
    if (method === 'session/prompt') {
      void handlePrompt(id, params);
      return;
    }
    write({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unsupported ACP method: ${method}` } });
  });
}

serve().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
