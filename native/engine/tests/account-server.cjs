Promise.all([import('node:readline'), import('node:fs')]).then(([{ createInterface }, { existsSync, readFileSync, writeFileSync, unlinkSync }]) => {
const write = value => process.stdout.write(JSON.stringify(value) + '\n');
let starts = 0;
let externalTokens;
let heldRead;
let earlyReply;
let cancelReply;
setInterval(() => {
  if (existsSync('disconnect-account')) { unlinkSync('disconnect-account'); process.exit(0); }
  if (existsSync('notify-updated')) {
    unlinkSync('notify-updated');
    write({ method: 'account/updated', params: { authMode: 'chatgpt' } });
    write({ id: 'notification-barrier', method: 'currentTime/read', params: {} });
  }
  if (heldRead !== undefined && existsSync('release-read')) {
    const reply = existsSync('stale-error') ? { error: { code: -32000, message: 'synthetic stale failure' } } : { result: { account: null } };
    write({ id: heldRead, ...reply });
    heldRead = undefined;
  }
  if (!existsSync('finish-login')) return;
  unlinkSync('finish-login');
  writeFileSync(process.env.CODEX_HOME + '/auth.json', JSON.stringify({ tokens: { access_token: 'synthetic-access', account_id: 'synthetic-account', refresh_token: 'synthetic-refresh' } }));
  write({ method: 'account/login/completed', params: { loginId: `native-login-${starts}`, success: true } });
}, 10).unref();
createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  if (!message.method) {
    if (message.id === 'notification-barrier' && message.result?.currentTimeAt) writeFileSync('notification-received', '');
    if (message.id === 'early-barrier' && message.result?.currentTimeAt) { write(earlyReply); earlyReply = undefined; }
    if (message.id === 'cancel-barrier' && message.result?.currentTimeAt) { write(cancelReply); cancelReply = undefined; }
    return;
  }
  if (message.method === 'initialized') return;
  let result = {};
  if (message.method === 'initialize') result = { userAgent: 'account-fixture/1' };
  if (message.method === 'account/read') result = { account: existsSync(process.env.CODEX_HOME + '/auth.json') || externalTokens ? { type: 'chatgpt', email: 'saved@fixture.invalid', planType: 'plus' } : null };
  if (message.method === 'account/read' && existsSync('pause-read')) {
    unlinkSync('pause-read');
    heldRead = message.id;
    writeFileSync('read-pending', '');
    return;
  }
  if (message.method === 'account/login/start') {
    if (message.params.type === 'chatgptAuthTokens') externalTokens = message.params;
    else {
      result = { authUrl: 'https://auth.openai.com/fixture-login', loginId: `native-login-${++starts}` };
      if (existsSync('early-login')) {
        const success = readFileSync('early-login', 'utf8') === 'success';
        if (success) writeFileSync(process.env.CODEX_HOME + '/auth.json', JSON.stringify({ tokens: { access_token: 'synthetic-access', account_id: 'synthetic-account', refresh_token: 'synthetic-refresh' } }));
        earlyReply = { id: message.id, result };
        write({ method: 'account/login/completed', params: { loginId: result.loginId, success } });
        write({ id: 'early-barrier', method: 'currentTime/read', params: {} });
        return;
      }
    }
  }
  if (message.method === 'account/login/cancel') {
    if (message.params.loginId !== `native-login-${starts}`) process.exit(9);
    write({ method: 'account/login/completed', params: { loginId: message.params.loginId, success: false } });
    if (existsSync('cancel-fails')) {
      cancelReply = { id: message.id, error: { code: -32000, message: 'synthetic cancellation failure' } };
      write({ id: 'cancel-barrier', method: 'currentTime/read', params: {} });
      return;
    }
    result = { status: 'canceled' };
  }
  write({ id: message.id, result });
});
});
