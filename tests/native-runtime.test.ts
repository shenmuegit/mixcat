import test from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createNativeRuntime, type NativeRuntimeHandle } from '../src/core/native-runtime.js';
import { SharedAccount } from '../src/core/account.js';
import { projectDirectory } from '../src/core/paths.js';
import type { CodexPort, NativeClientOptions } from '../src/shared/types.js';
import { accountFixture } from './account-fixture.js';
import { deferred, until } from './runtime-fixture.js';

test('native runtime retains one failed close promise instead of replaying client close', async () => {
  let closes = 0;
  const runtime = createNativeRuntime({ executable: 'fixture', cwd: resolve('.'), home: resolve('.runtime'), mode: 'codex',
    account: {} as SharedAccount, isCurrent: () => true, onEvent() {}, onRequest() {}, onDisconnect() {}, onStatus() {},
    nativeFactory: () => ({ async connect() {}, async rpc() { return {}; }, async close() { closes++; throw new Error('close failed'); } }),
  });
  await runtime.connect();
  const first = runtime.close(), second = runtime.close();
  assert.equal(first, second);
  await assert.rejects(first, /close failed/);
  await assert.rejects(runtime.close(), /close failed/);
  assert.equal(closes, 1);
});

test('explicit shutdown retry reuses pending cleanup and retries only a rejected native close', async () => {
  let closes=0,failed=true;const gate=deferred();
  const runtime=createNativeRuntime({executable:'fixture',cwd:resolve('.'),home:resolve('.runtime'),mode:'codex',account:{} as SharedAccount,isCurrent:()=>true,onEvent(){},onDisconnect(){},onStatus(){},
    nativeFactory:()=>({async connect(){},async rpc(){return {};},async close(){closes++;await gate.promise;if(failed)throw Error('transient close failure');}})});
  const first=runtime.close();assert.equal(runtime.close(true),first);gate.resolve();await assert.rejects(first,/transient/);await assert.rejects(runtime.close(),/transient/);assert.equal(closes,1);
  failed=false;await runtime.close(true);await runtime.close(true);assert.equal(closes,2);
});

function host(t: { after(fn: () => Promise<void>): void }, account: SharedAccount, overrides: Partial<CodexPort> = {}) {
  let options!: NativeClientOptions, current = true;
  const replies: { id: string | number; result: any }[] = [], errors: { id: string | number; error: any }[] = [];
  const events: string[] = [], requests: string[] = [];
  let changes = 0, disconnects = 0;
  const runtime = createNativeRuntime({ executable: 'fixture', cwd: resolve('.'), home: resolve('.runtime'), mode: 'codex', account,
    isCurrent: () => current, onEvent: event => { events.push(event.method); }, onRequest: request => { requests.push(request.method); },
    onDisconnect: () => { disconnects++; }, onStatus: () => { changes++; },
    nativeFactory(value) {
      options = value;
      return { async connect() {}, async rpc() { return { account: { email: 'fixture' } }; }, async close() {},
        respond: (id, result) => { replies.push({ id, result }); }, reject: (id, error) => { errors.push({ id, error }); }, ...overrides };
    },
  });
  t.after(() => runtime.close());
  return { runtime, get options() { return options; }, replies, errors, events, requests,
    get changes() { return changes; }, get disconnects() { return disconnects; }, replace() { current = false; } };
}

test('connect callbacks use the registered owner, host time is real, and unsupported requests are rejected and forwarded', async t => {
  let owner: NativeRuntimeHandle | undefined, options!: NativeClientOptions;
  const replies: any[] = [], errors: any[] = [], requests: string[] = [], events: string[] = [];
  const runtime = createNativeRuntime({ executable: 'fixture', cwd: resolve('.'), home: resolve('.runtime'), mode: 'codex', account: {} as SharedAccount,
    isCurrent: () => owner === runtime, onStatus() {}, onDisconnect() {},
    onEvent: event => { assert.equal(owner, runtime); assert.equal(owner.status.connected, false); events.push(event.method); },
    onRequest: request => { requests.push(request.method); },
    nativeFactory(value) {
      options = value;
      return { async connect() { options.onEvent({ method: 'connected-during-connect', params: {} }); options.onRequest!({ id: 1, method: 'currentTime/read', params: {} }); },
        async rpc() { return {}; }, async close() {}, respond: (_id, result) => { replies.push(result); }, reject: (_id, error) => { errors.push(error); } };
    },
  });
  t.after(() => runtime.close());
  owner = runtime;
  const before = Math.floor(Date.now() / 1000);
  await runtime.connect();
  assert.equal(runtime.status.connected, true);
  assert.deepEqual(events, ['connected-during-connect']);
  assert.equal(replies.length, 1);
  assert.ok(replies[0].currentTimeAt >= before && replies[0].currentTimeAt <= Math.floor(Date.now() / 1000));
  options.onRequest!({ id: 2, method: 'item/tool/call', params: {} });
  options.onRequest!({ id: 3, method: 'item/tool/requestUserInput', params: {} });
  assert.equal(errors[0].code, -32601);
  assert.deepEqual(requests, ['item/tool/call', 'item/tool/requestUserInput']);
});

test('two native runtimes share one account refresh and only receive access credentials', async t => {
  const root = mkdtempSync(resolve(projectDirectory(resolve('.'), '.runtime', 'implementation', 'fixtures'), 'native-host-'));
  const fake = accountFixture(), gate = deferred(), entered = deferred();
  let forcedReads = 0;
  const account = new SharedAccount(root, 'fixture', () => {}, options => {
    const port = fake.factory(options), rpc = port.rpc;
    port.rpc = async (method, params) => { if (method === 'account/read' && params.refreshToken) { forcedReads++; entered.resolve(); await gate.promise; } return rpc(method, params); };
    return port;
  });
  t.after(() => account.close());
  const first = host(t, account), second = host(t, account);
  await Promise.all([first.runtime.connect(), second.runtime.connect()]);
  first.options.onRequest!({ id: 'first', method: 'account/chatgptAuthTokens/refresh', params: { previousAccountId: 'test-account' } });
  await entered.promise;
  second.options.onRequest!({ id: 'second', method: 'account/chatgptAuthTokens/refresh', params: {} });
  gate.resolve();
  await until(() => first.replies.length === 1 && second.replies.length === 1);
  assert.equal(forcedReads, 1);
  assert.deepEqual(first.replies[0].result, { accessToken: 'test-access-1', chatgptAccountId: 'test-account', chatgptPlanType: 'plus' });
  assert.deepEqual(second.replies[0].result, first.replies[0].result);
});

test('a rejected host token recovers after a host update or a completed Mixcat login', async t => {
  const root = mkdtempSync(join(projectDirectory(resolve('.'), '.runtime', 'implementation', 'fixtures'), 'host-refresh-'));
  const hostHome = projectDirectory(root, 'host'), file = join(hostHome, 'auth.json');
  const previous = process.env.MIXCAT_HOST_CODEX_HOME;
  process.env.MIXCAT_HOST_CODEX_HOME = hostHome;
  t.after(() => { if (previous === undefined) delete process.env.MIXCAT_HOST_CODEX_HOME; else process.env.MIXCAT_HOST_CODEX_HOME = previous; });
  const original = JSON.stringify({ tokens: { access_token: 'old-host-access', account_id: 'host-account', refresh_token: 'host-refresh' } });
  writeFileSync(file, original);
  let accountOptions!: NativeClientOptions, loggedIn = false;
  const account = new SharedAccount(root, 'fixture', () => {}, options => {
    accountOptions = options;
    return { async connect() {}, async close() {}, async rpc(method) {
      if (method === 'account/login/start') return { authUrl: 'https://auth.openai.com/test-login', loginId: 'native-login' };
      return { account: loggedIn ? { email: 'own@example.invalid' } : null };
    } };
  });
  t.after(() => account.close());
  const h = host(t, account);
  await h.runtime.connect(); await h.runtime.ensureAccount();
  assert.equal(h.runtime.status.authenticated, true);
  h.options.onRequest!({ id: 'read-host', method: 'account/chatgptAuthTokens/refresh', params: { previousAccountId: 'host-account' } });
  await until(() => h.replies.length === 1);
  assert.equal(h.replies[0].result.accessToken, 'old-host-access');
  h.options.onRequest!({ id: 'rejected-host', method: 'account/chatgptAuthTokens/refresh', params: { reason: 'unauthorized', previousAccountId: 'host-account' } });
  await until(() => h.errors.length === 1);
  assert.equal(h.replies.length, 1);
  assert.equal(h.errors.length, 1);
  assert.equal(account.status.authenticated, false);
  assert.equal(h.runtime.status.authenticated, false);
  await assert.rejects(account.credentials(), /重新登录/);
  assert.equal(account.status.authenticated, false);
  assert.equal(readFileSync(file, 'utf8'), original);
  assert.equal(existsSync(join(root, '.runtime/client/account/auth.json')), false);
  writeFileSync(file, JSON.stringify({ tokens: { access_token: 'new-host-access', account_id: 'host-account' } }));
  await h.runtime.ensureAccount();
  assert.equal(account.status.authenticated, true);
  assert.equal(h.runtime.status.authenticated, true);
  assert.doesNotMatch(JSON.stringify(account.status), /old-host-access|host-refresh|new-host-access/);
  h.options.onRequest!({ id: 'replacement-rejected', method: 'account/chatgptAuthTokens/refresh', params: { reason: 'unauthorized', previousAccountId: 'host-account' } });
  await until(() => h.errors.length === 2);
  assert.equal(account.status.authenticated, false);
  assert.equal(await account.login('relogin'), 'https://auth.openai.com/test-login');
  const ownHome = projectDirectory(root, '.runtime', 'client', 'account');
  writeFileSync(join(ownHome, 'auth.json'), JSON.stringify({ tokens: { access_token: 'own-login-access', account_id: 'own-account' } }));
  loggedIn = true;
  accountOptions.onEvent({ method: 'account/login/completed', params: { success: true, loginId: 'native-login' } });
  assert.equal((await account.credentials())!.accessToken, 'own-login-access');
  assert.equal(account.status.login, undefined);
  await h.runtime.ensureAccount();
  assert.equal(account.status.authenticated, true);
  assert.equal(h.runtime.status.authenticated, true);
});

test('the Mixcat account owner can confirm its current token during a forced native refresh', async t => {
  const root = mkdtempSync(join(projectDirectory(resolve('.'), '.runtime', 'implementation', 'fixtures'), 'own-refresh-'));
  const home = projectDirectory(root, '.runtime', 'client', 'account');
  writeFileSync(join(home, 'auth.json'), JSON.stringify({ tokens: { access_token: 'own-access', account_id: 'own-account' } }));
  const reads: unknown[] = [];
  const account = new SharedAccount(root, 'fixture', () => {}, () => ({ async connect() {}, async close() {}, async rpc(method, params) {
    assert.equal(method, 'account/read'); reads.push(params.refreshToken);
    return { account: { email: 'own@example.invalid' } };
  } }));
  t.after(() => account.close());
  const h = host(t, account);
  await h.runtime.connect(); await h.runtime.ensureAccount();
  h.options.onRequest!({ id: 'own-refresh', method: 'account/chatgptAuthTokens/refresh', params: { reason: 'unauthorized', previousAccountId: 'own-account' } });
  await until(() => h.replies.length + h.errors.length > 0);
  assert.equal(h.errors.length, 0);
  assert.equal(h.replies[0].result.accessToken, 'own-access');
  assert.deepEqual(reads, [false, true]);
  assert.equal(account.status.authenticated, true);
});

test('older runtime refreshes can use a newer host token and each runtime tracks the token it receives', async t => {
  const root = mkdtempSync(join(projectDirectory(resolve('.'), '.runtime', 'implementation', 'fixtures'), 'shared-host-refresh-'));
  const hostHome = projectDirectory(root, 'host'), file = join(hostHome, 'auth.json');
  const previous = process.env.MIXCAT_HOST_CODEX_HOME;
  process.env.MIXCAT_HOST_CODEX_HOME = hostHome;
  t.after(() => { if (previous === undefined) delete process.env.MIXCAT_HOST_CODEX_HOME; else process.env.MIXCAT_HOST_CODEX_HOME = previous; });
  const save = (accessToken: string) => writeFileSync(file, JSON.stringify({ tokens: { access_token: accessToken, account_id: 'host-account' } }));
  save('old-host-access');
  const account = new SharedAccount(root, 'fixture', () => {}, () => ({ async connect() {}, async close() {}, async rpc() { return { account: null }; } }));
  t.after(() => account.close());
  const first = host(t, account), second = host(t, account);
  await Promise.all([first.runtime.connect(), second.runtime.connect()]);
  await Promise.all([first.runtime.ensureAccount(), second.runtime.ensureAccount()]);
  save('new-host-access');
  first.options.onRequest!({ id: 'first-update', method: 'account/chatgptAuthTokens/refresh', params: { reason: 'unauthorized', previousAccountId: 'host-account' } });
  await until(() => first.replies.length === 1);
  second.options.onRequest!({ id: 'older-session', method: 'account/chatgptAuthTokens/refresh', params: { reason: 'unauthorized', previousAccountId: 'host-account' } });
  await until(() => second.replies.length === 1);
  assert.equal(first.replies[0].result.accessToken, 'new-host-access');
  assert.deepEqual(second.replies[0].result, first.replies[0].result);
  assert.equal(account.status.authenticated, true);
  first.options.onRequest!({ id: 'new-token-rejected', method: 'account/chatgptAuthTokens/refresh', params: { reason: 'unauthorized', previousAccountId: 'host-account' } });
  await until(() => first.errors.length === 1);
  assert.equal(first.replies.length, 1);
  assert.equal(account.status.authenticated, false);
  await assert.rejects(account.credentials(), /重新登录/);
  save('replacement-host-access');
  await Promise.all([first.runtime.ensureAccount(), second.runtime.ensureAccount()]);
  assert.equal(account.status.authenticated, true);
  assert.equal(first.runtime.status.authenticated, true);
  assert.equal(second.runtime.status.authenticated, true);
  writeFileSync(file, JSON.stringify({ tokens: { access_token: 'other-account-access', account_id: 'other-account' } }));
  await first.runtime.ensureAccount();
  first.options.onRequest!({ id: 'previous-account', method: 'account/chatgptAuthTokens/refresh', params: { reason: 'unauthorized', previousAccountId: 'host-account' } });
  await until(() => first.errors.length === 2);
  assert.equal(account.status.authenticated, true);
  assert.equal((await account.credentials())!.chatgptAccountId, 'other-account');
});

for (const fence of ['resolved', 'replaced', 'disconnected', 'closed'] as const) for (const failure of [false, true]) {
  test(`${fence} native refresh ignores late ${failure ? 'failure' : 'success'}`, async t => {
    const release = deferred();
    const account = { async credentials() { await release.promise; if (failure) throw new Error('late error'); return { accessToken: 'access', chatgptAccountId: 'account', chatgptPlanType: null }; } } as SharedAccount;
    const h = host(t, account);
    await h.runtime.connect();
    h.runtime.status.authenticated = true;
    h.options.onRequest!({ id: 'refresh', method: 'account/chatgptAuthTokens/refresh', params: {} });
    if (fence === 'resolved') h.options.onEvent({ method: 'serverRequest/resolved', params: { requestId: 'refresh' } });
    if (fence === 'replaced') h.replace();
    if (fence === 'disconnected') { h.options.onDisconnect('disconnect'); h.options.onDisconnect('duplicate'); assert.equal(h.disconnects, 1); }
    if (fence === 'closed') await h.runtime.close();
    const changes = h.changes;
    release.resolve(); await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(h.replies, []); assert.deepEqual(h.errors, []);
    assert.equal(h.changes, changes); assert.equal(h.runtime.status.authenticated, true);
    if (fence === 'resolved') assert.deepEqual(h.events, ['serverRequest/resolved']);
  });
}

test('refresh rejects a changed account but an expired reply does not invalidate authentication', async t => {
  const account = { async credentials() { return { accessToken: 'access', chatgptAccountId: 'current', chatgptPlanType: null }; } } as SharedAccount;
  const h = host(t, account);
  await h.runtime.connect();
  h.options.onRequest!({ id: 'refresh', method: 'account/chatgptAuthTokens/refresh', params: { previousAccountId: 'previous' } });
  await until(() => h.errors.length === 1);
  assert.equal(h.errors[0].error.code, -32000);
  assert.equal(h.runtime.status.authenticated, false);
  const expired = host(t, account, { respond() { throw new Error('request expired'); } });
  await expired.runtime.connect(); expired.runtime.status.authenticated = true;
  expired.options.onRequest!({ id: 'expired', method: 'account/chatgptAuthTokens/refresh', params: {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(expired.runtime.status.authenticated, true); assert.equal(expired.runtime.status.error, null);
  assert.deepEqual(expired.errors, []);
});
