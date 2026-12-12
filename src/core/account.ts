import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { CodexPort, NativeClientOptions, RuntimeStatus } from '../shared/types.js';
import { createCodexClient } from './codex.js';
import { insideProject, projectDirectory } from './paths.js';
import { hostCodexHome, loadModels } from './catalog.js';

interface AccountTokens { accessToken: string; chatgptAccountId: string; chatgptPlanType: string | null; }
interface Connection { client: CodexPort; connected: boolean; closing?: Promise<void>; closeFailed?: boolean; }
interface LoginAttempt {
  requestId: string;
  nativeId?: string;
  earlyResults: Map<string, boolean>;
  cancelRequested?: boolean;
  failedDuringCancel?: boolean;
}
const loginNotCompleted = 'Codex 登录未完成，请重试。';

// Only the account owner holds refresh credentials; project servers receive access tokens in memory.
export class SharedAccount {
  readonly status: RuntimeStatus = { connected: false, authenticated: false, accountLabel: null, error: null, mode: 'codex' };
  private connection: Connection | undefined;
  private connecting: Promise<Connection> | undefined;
  private reading: { force: boolean; rejectedFingerprint?: string; promise: Promise<AccountTokens | null> } | undefined;
  private rejectedHostFingerprint: string | undefined;
  private loginAttempt: LoginAttempt | undefined;
  private authRevision = 0;
  private owned = new Set<Connection>();
  private closed = false;
  private closing: Promise<void> | undefined;
  private closeFailed = false;
  constructor(private root: string, private executable: string, private changed: () => void, private factory = createCodexClient) {}
  private current(connection: Connection) { return !this.closed && this.connection === connection && connection.connected; }
  private retire(connection: Connection, retryFailed = false) {
    if (retryFailed && connection.closeFailed) { connection.closing = undefined; connection.closeFailed = false; }
    connection.closing ??= Promise.resolve().then(() => connection.client.close()).catch(error => { connection.closeFailed = true; throw error; });
    void connection.closing.then(() => this.owned.delete(connection), () => {});
    return connection.closing;
  }
  private client(): Promise<Connection> {
    if (this.closed) return Promise.reject(new Error('客户端账号连接已关闭。'));
    if (this.connecting) return this.connecting;
    if (this.connection?.connected) return Promise.resolve(this.connection);
    const pending = (async () => {
      if (this.connection) { const old = this.connection; this.connection = undefined; await this.retire(old); }
      if (this.closed) throw new Error('客户端账号连接已关闭。');
      const home = projectDirectory(this.root, '.runtime', 'client', 'account');
      let connection: Connection;
      const alive = () => !this.closed && this.connection === connection;
      const options: NativeClientOptions = { executable: this.executable, home, cwd: this.root,
        onDisconnect: error => {
          if (!alive()) return;
          connection.connected = false;
          this.loginAttempt = undefined;
          delete this.status.login;
          Object.assign(this.status, { connected: false, authenticated: false, error });
          this.changed();
        },
        onEvent: event => {
          if (!alive()) return;
          if (event.method === 'account/login/completed') {
            const attempt = this.loginAttempt;
            const loginId = event.params?.loginId;
            const success = event.params?.success === true;
            if (attempt && typeof loginId === 'string') {
              if (!attempt.nativeId) attempt.earlyResults.set(loginId, success);
              else if (attempt.nativeId === loginId) { this.completeLogin(attempt, success); return; }
            }
            if (!success) return;
          }
          if (['account/login/completed', 'account/updated'].includes(event.method)) { this.authRevision++; void this.credentials().catch(() => {}); }
        },
        onRequest: request => {
          if (!alive()) return;
          if (request.method === 'currentTime/read') connection.client.respond?.(request.id, { currentTimeAt: Math.floor(Date.now() / 1000) });
          else connection.client.reject?.(request.id, { code: -32601, message: 'The account connection does not run project tasks.' });
        } };
      connection = { client: this.factory(options), connected: false };
      this.owned.add(connection); this.connection = connection;
      try {
        await connection.client.connect();
        if (!alive()) throw new Error('客户端账号连接已关闭或更换。');
        connection.connected = true;
        const native = connection.client.info?.();
        Object.assign(this.status, { connected: true, error: null, native, version: native?.version ?? undefined });
        this.changed(); return connection;
      } catch (error) {
        if (alive()) { connection.connected = false; this.status.connected = false; this.status.error = 'Codex 账号连接失败，请重试连接。'; this.changed(); }
        await this.retire(connection); throw error;
      }
    })();
    this.connecting = pending;
    void pending.finally(() => { if (this.connecting === pending) this.connecting = undefined; }).catch(() => {});
    return pending;
  }
  credentials(force = false, rejectedFingerprint?: string): Promise<AccountTokens | null> {
    if (this.closed) return Promise.reject(new Error('客户端账号连接已关闭。'));
    if (this.reading) {
      if (force && !this.reading.force || rejectedFingerprint && rejectedFingerprint !== this.reading.rejectedFingerprint) {
        const reread = () => this.credentials(force, rejectedFingerprint);
        return this.reading.promise.then(reread, reread);
      }
      return this.reading.promise;
    }
    const operation = { force, rejectedFingerprint, promise: this.readCredentials(force, rejectedFingerprint) };
    this.reading = operation;
    void operation.promise.finally(() => { if (this.reading === operation) this.reading = undefined; }).catch(() => {});
    return operation.promise;
  }
  private async readCredentials(force: boolean, rejectedFingerprint?: string): Promise<AccountTokens | null> {
    const connection = await this.client();
    if (!this.current(connection)) throw new Error('客户端账号连接已关闭或更换。');
    const revision = this.authRevision;
    try {
      const ownAuth = insideProject(this.root, join(this.root, '.runtime', 'client', 'account', 'auth.json'));
      const authFile = existsSync(ownAuth) ? ownAuth : join(hostCodexHome(), 'auth.json');
      const hostAuth = authFile !== ownAuth && existsSync(authFile);
      let result: any;
      for (let attempt = 0; !hostAuth && attempt < 2; attempt++) {
        try { result = await connection.client.rpc('account/read', { refreshToken: force }); break; }
        catch (error) {
          if (attempt || !(error instanceof Error) || error.message !== 'workspace routing discovery timed out') throw error;
          await new Promise(resolve => setTimeout(resolve, 250));
          if (!this.current(connection)) throw new Error('客户端账号连接已关闭或更换。');
        }
      }
      if (!this.current(connection)) throw new Error('客户端账号连接已关闭或更换。');
      if (revision !== this.authRevision) return this.readCredentials(force, rejectedFingerprint);
      if (!hostAuth && !result.account) { Object.assign(this.status, { authenticated: false, accountLabel: null, error: null }); this.changed(); return null; }
      let auth: any;
      try { auth = JSON.parse(readFileSync(authFile, 'utf8')); }
      catch { throw new Error('无法读取客户端 Codex 登录凭据，请在设置中重新登录。'); }
      const accessToken = auth?.tokens?.access_token, chatgptAccountId = auth?.tokens?.account_id;
      if (typeof accessToken !== 'string' || !accessToken || typeof chatgptAccountId !== 'string' || !chatgptAccountId) throw new Error('客户端 Codex 登录凭据不完整，请在设置中重新登录。');
      if (hostAuth) {
        const fingerprint = createHash('sha256').update(accessToken).digest('hex');
        if (fingerprint === rejectedFingerprint || fingerprint === this.rejectedHostFingerprint) {
          this.rejectedHostFingerprint = fingerprint;
          throw new Error('Codex 登录凭据已失效，请在设置中重新登录。');
        }
      }
      Object.assign(this.status, { authenticated: true, accountLabel: result?.account?.email ?? 'Codex 已登录', error: null });
      this.changed();
      return { accessToken, chatgptAccountId, chatgptPlanType: result?.account?.planType ?? null };
    } catch (error) {
      if (this.current(connection) && revision !== this.authRevision) return this.readCredentials(force, rejectedFingerprint);
      if (this.current(connection)) { this.status.authenticated = false; this.status.error = '读取 Codex 账号失败，请重试连接或重新登录。'; this.changed(); }
      throw error;
    }
  }
  async models() {
    const connection = await this.client();
    const models = await loadModels(connection.client);
    if (!this.current(connection)) throw new Error('客户端账号连接已关闭或更换。');
    return models;
  }
  async connect() { await this.credentials(); }
  async restore() {
    if (this.closed) throw new Error('客户端账号连接已关闭。');
    if (existsSync(insideProject(this.root, join(this.root, '.runtime', 'client', 'account', 'auth.json'))) || existsSync(join(hostCodexHome(), 'auth.json'))) await this.connect();
  }
  private finishLogin(attempt: LoginAttempt, error?: string) {
    if (this.loginAttempt !== attempt) return;
    this.loginAttempt = undefined;
    delete this.status.login;
    if (error) this.status.loginError = error;
    else delete this.status.loginError;
    this.changed();
  }
  private completeLogin(attempt: LoginAttempt, success: boolean) {
    if (!success) {
      if (attempt.cancelRequested) attempt.failedDuringCancel = true;
      else this.finishLogin(attempt, loginNotCompleted);
      return;
    }
    this.authRevision++;
    void this.credentials().then(
      tokens => this.finishLogin(attempt, tokens ? undefined : '未读取到已授权的 Codex 账号，请重试。'),
      () => this.finishLogin(attempt),
    );
  }
  async login(requestId: string = crypto.randomUUID()) {
    if (this.loginAttempt) throw new Error('正在等待 Codex 授权。');
    const attempt: LoginAttempt = { requestId, earlyResults: new Map() };
    this.loginAttempt = attempt;
    this.status.login = { requestId, phase: 'opening' };
    delete this.status.loginError;
    this.changed();
    try {
      const connection = await this.client();
      if (!this.current(connection)) throw new Error('客户端账号连接已关闭或更换。');
      const result = await connection.client.rpc('account/login/start', { type: 'chatgpt' });
      if (!this.current(connection)) throw new Error('客户端账号连接已关闭或更换。');
      if (typeof result?.authUrl !== 'string' || !result.authUrl) throw new Error('Codex 未返回登录地址。');
      if (typeof result.loginId !== 'string' || !result.loginId) {
        this.finishLogin(attempt);
        return result.authUrl;
      }
      attempt.nativeId = result.loginId;
      this.status.login = { requestId, phase: 'waiting' };
      const earlyResult = attempt.earlyResults.get(result.loginId);
      attempt.earlyResults.clear();
      if (earlyResult !== undefined) { this.completeLogin(attempt, earlyResult); return; }
      this.changed();
      return result.authUrl;
    } catch (error) {
      this.finishLogin(attempt);
      throw error;
    }
  }
  async cancelLogin(requestId: string) {
    const attempt = this.loginAttempt, connection = this.connection;
    if (!connection || !this.current(connection) || attempt?.requestId !== requestId || !attempt.nativeId || attempt.cancelRequested) return;
    attempt.cancelRequested = true;
    try {
      const result = await connection.client.rpc('account/login/cancel', { loginId: attempt.nativeId });
      if (result?.status === 'canceled') this.finishLogin(attempt, '已取消 Codex 登录，可以重试。');
      else if (result?.status === 'notFound') this.finishLogin(attempt, attempt.failedDuringCancel ? loginNotCompleted : undefined);
      else throw new Error('未收到取消 Codex 登录的确认，请重试。');
    } catch (error) {
      if (attempt.failedDuringCancel) this.finishLogin(attempt, loginNotCompleted);
      else if (this.loginAttempt === attempt) throw error;
    } finally { attempt.cancelRequested = false; }
  }
  async discardUnopenedLogin(requestId: string) {
    const attempt = this.loginAttempt, connection = this.connection;
    if (!attempt || attempt.requestId !== requestId) return;
    this.finishLogin(attempt);
    // The user cannot finish a login whose URL the desktop could not open.
    if (attempt.nativeId && connection && this.current(connection)) {
      await connection.client.rpc('account/login/cancel', { loginId: attempt.nativeId }, 2000).catch(() => {});
    }
  }
  close(retryFailed = false): Promise<void> {
    if (retryFailed && this.closeFailed) { this.closing = undefined; this.closeFailed = false; }
    if (this.closing) return this.closing;
    this.closed = true;
    this.closing = (async () => {
      const results = await Promise.allSettled([...this.owned].map(connection => this.retire(connection, retryFailed)));
      const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
      if (errors.length) throw new AggregateError(errors, '客户端账号连接未全部关闭。');
    })().catch(error => { this.closeFailed = true; throw error; });
    return this.closing;
  }
}
