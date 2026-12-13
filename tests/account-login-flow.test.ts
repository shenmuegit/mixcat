import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { WorkflowEngine } from '../src/core/engine.js';
import { projectDirectory } from '../src/core/paths.js';
import { openAccountLoginUrl } from './fixtures/legacy-desktop/policy.js';
import { accountFixture } from './account-fixture.js';
import { deferred, until } from './runtime-fixture.js';

test('the account tracks the current browser authorization through cancellation and confirmation', async t => {
  const root = mkdtempSync(join(projectDirectory(resolve('.'), '.runtime', 'implementation', 'fixtures'), 'account-browser-'));
  const account = accountFixture();
  account.authenticated = false;
  const held = deferred();
  const entered = deferred();
  let starts = 0;
  const cancellations: string[] = [];
  const engine = new WorkflowEngine({ workbenchRoot: root, executable: 'fixture', accountFactory(options) {
    const client = account.factory(options);
    const baseRpc = client.rpc;
    client.rpc = async (method, params) => {
      if (method === 'account/login/start') {
        const number = ++starts;
        if (number === 1) { entered.resolve(); await held.promise; }
        return { authUrl: 'https://auth.openai.com/test-login', loginId: `native-${number}` };
      }
      if (method === 'account/login/cancel') {
        assert(params && typeof params === 'object' && 'loginId' in params && typeof params.loginId === 'string');
        cancellations.push(params.loginId);
        if (params.loginId === 'native-3') throw new Error('Fixture cancellation transport failed');
        options.onEvent({ method: 'account/login/completed', params: { loginId: params.loginId, success: false } });
        return { status: 'canceled' };
      }
      return baseRpc(method, params);
    };
    return client;
  }, nativeFactory() { assert.fail('Account settings must not start a project session'); } });
  t.after(async () => { held.resolve(); await engine.close(); });
  await engine.init();
  const snapshot = async () => (await engine.command({ type: 'snapshot' })).snapshot.account!;
  const finish = (number: number, success: boolean) => account.options.onEvent({
    method: 'account/login/completed', params: { loginId: `native-${number}`, success },
  });
  const first = engine.command({ type: 'login' }, 'browser-a');
  void first.catch(() => {});
  await entered.promise;
  assert.deepEqual((await snapshot()).login, { requestId: 'browser-a', phase: 'opening' });
  await assert.rejects(engine.command({ type: 'login' }, 'duplicate'), /正在.*授权/);
  held.resolve();
  const authorizedPage = await first;
  assert.deepEqual(authorizedPage.snapshot.account!.login, { requestId: 'browser-a', phase: 'waiting' });
  assert.doesNotMatch(JSON.stringify(authorizedPage.snapshot.account), /native-1|test-access/);
  assert.equal(starts, 1);

  await engine.command({ type: 'cancel_account_login', requestId: 'browser-a' });
  assert.deepEqual(cancellations, ['native-1']);
  assert.equal((await snapshot()).login, undefined);
  assert.match((await snapshot()).loginError!, /已取消/);

  const second = await engine.command({ type: 'login' }, 'browser-b');
  assert.deepEqual(second.snapshot.account!.login, { requestId: 'browser-b', phase: 'waiting' });
  finish(1, false);
  await engine.command({ type: 'cancel_account_login', requestId: 'browser-a' });
  assert.deepEqual(cancellations, ['native-1']);
  assert.equal((await snapshot()).loginError, undefined);
  assert.equal((await snapshot()).login?.requestId, 'browser-b');
  finish(2, false);
  assert.equal((await snapshot()).login, undefined);
  assert.match((await snapshot()).loginError!, /未完成/);

  const unopened = await engine.command({ type: 'login' }, 'browser-c');
  await assert.rejects(openAccountLoginUrl(unopened.authUrl!, async url => {
    assert.equal(url, 'https://auth.openai.com/test-login');
    throw new Error('Fixture shell refused to launch');
  }, () => engine.discardUnopenedAccountLogin('browser-c')), /无法打开 Codex 授权页面/);
  assert.deepEqual(cancellations, ['native-1', 'native-3']);
  assert.equal((await snapshot()).login, undefined);

  await engine.command({ type: 'login' }, 'browser-d');
  await engine.discardUnopenedAccountLogin('browser-c');
  assert.equal((await snapshot()).login?.requestId, 'browser-d');
  let confirmed = false;
  const unsubscribe = engine.subscribe(update => {
    const status = update.kind === 'full' ? update.snapshot.account : update.account;
    confirmed = !!status?.authenticated && !status.login;
  });
  t.after(unsubscribe);
  account.authenticated = true;
  finish(4, true);
  await until(() => confirmed);
  assert.equal((await snapshot()).loginError, undefined);
  assert.equal(starts, 4);
});

test('the login launcher never opens an unsupported address and discards its unpublished attempt', async () => {
  let discarded = false;
  await assert.rejects(openAccountLoginUrl('https://example.invalid/authorize', async () => {
    assert.fail('Only the established Codex hosts can open');
  }, async () => { discarded = true; }), /不受支持的登录地址/);
  assert.equal(discarded, true);
});
