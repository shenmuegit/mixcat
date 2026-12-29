import { useEffect, useId, useState, type FormEvent } from 'react';
import type { AgentProviderStatus, AgentRuntimeState, NativeAgentId } from '../shared/types';
import { Icon } from './Icon';
import { commandMessage, type Execute } from './execute-command';

const FALLBACK_PROVIDERS: AgentProviderStatus[] = [
  {
    id: 'codex',
    name: 'Codex',
    protocol: 'codex-app-server',
    available: false,
    executable: null,
    configuredExecutable: null,
    authenticated: false,
    statusText: '正在读取 Codex 运行时状态…',
    capabilities: {
      supportsSteer: true,
      supportsCodexPlugins: true,
      supportsOauthBrowserLogin: true,
      requiresMcpTurnMetadata: true,
    },
  },
  {
    id: 'antigravity',
    name: 'Antigravity (ACP)',
    protocol: 'acp-v1',
    available: false,
    executable: null,
    configuredExecutable: null,
    authenticated: false,
    statusText: '正在读取 Antigravity (ACP) 运行时状态…',
    capabilities: {
      supportsSteer: true,
      supportsCodexPlugins: false,
      supportsOauthBrowserLogin: false,
      requiresMcpTurnMetadata: false,
    },
  },
];

export function AgentRuntimeSettings({ agentRuntime, execute, busy }: {
  agentRuntime: AgentRuntimeState | null;
  execute: Execute;
  busy: boolean;
}) {
  const providers = agentRuntime?.providers?.length ? agentRuntime.providers : FALLBACK_PROVIDERS;
  const active: NativeAgentId = agentRuntime?.active ?? 'codex';
  const antigravity = providers.find(provider => provider.id === 'antigravity');
  const [agyPath, setAgyPath] = useState(antigravity?.configuredExecutable ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const groupId = useId();
  const pathInputId = useId();
  const errorId = useId();

  useEffect(() => {
    setAgyPath(antigravity?.configuredExecutable ?? '');
  }, [antigravity?.configuredExecutable]);

  const disabled = busy || saving;

  async function applyRuntime(agent: NativeAgentId, executable?: string | null) {
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const command = executable === undefined
        ? { type: 'set_agent_runtime' as const, agent }
        : { type: 'set_agent_runtime' as const, agent, executable };
      const reply = await execute(command, undefined, { handleFailure: 'caller' });
      if (reply) {
        const label = providers.find(p => p.id === agent)?.name ?? agent;
        setNotice(`已切换到 ${label}。`);
      }
    } catch (caught) {
      setError(commandMessage(caught) || '切换全局 Agent 运行时失败，请重试。');
    } finally {
      setSaving(false);
    }
  }

  function submitAntigravityPath(event: FormEvent) {
    event.preventDefault();
    const trimmed = agyPath.trim();
    void applyRuntime('antigravity', trimmed ? trimmed : null);
  }

  return <>
    <p className="muted">选择整个 Mixcat 客户端当前使用的唯一原生 Agent 运行时（同时作用于项目工作流与个人信息流）。切换前请先完成、停止或处理所有未完成的项目任务与信息流运行；切换后保留各后端独立的会话线程与只读历史，切回原后端可继续原会话。</p>
    <div className="agent-runtime-picker" role="radiogroup" aria-labelledby={groupId} aria-describedby={error ? errorId : undefined}>
      <span id={groupId} className="visually-hidden">全局 Agent 运行时</span>
      <div className="agent-runtime-list">
        {providers.map(provider => {
          const selected = active === provider.id;
          return <label className="agent-runtime-choice" key={provider.id}>
            <input type="radio" name={groupId} value={provider.id} checked={selected} disabled={disabled}
              onChange={() => { if (!selected) void applyRuntime(provider.id); }} />
            <div className="agent-runtime-copy">
              <div className="agent-runtime-title">
                <strong>{provider.name}</strong>
                <span className="agent-runtime-protocol">{provider.protocol}</span>
                {selected && <Icon name="check" size={14} />}
              </div>
              <p className="field-note">{provider.statusText}</p>
              {provider.executable && <p className="agent-runtime-executable"><code>{provider.executable}</code></p>}
            </div>
          </label>;
        })}
      </div>
    </div>
    <form className="agent-runtime-path-form" onSubmit={submitAntigravityPath}>
      <label htmlFor={pathInputId}>Antigravity CLI（<code>agy</code>）路径覆盖（可选）</label>
      <div className="input-with-button">
        <input id={pathInputId} type="text" value={agyPath} disabled={disabled}
          placeholder="留空则自动检测 MIXCAT_AGY 或系统 PATH 中的 agy"
          onChange={event => { setAgyPath(event.target.value); setError(null); }} />
        <button type="submit" className="button secondary" disabled={disabled}>
          {active === 'antigravity' ? '保存路径' : '保存并切换到 Antigravity'}
        </button>
        {antigravity?.configuredExecutable && <button type="button" className="button secondary" disabled={disabled}
          onClick={() => { setAgyPath(''); void applyRuntime('antigravity', null); }}>
          {active === 'antigravity' ? '恢复自动检测' : '清除路径并切换到 Antigravity'}
        </button>}
      </div>
      <p className="field-note">支持标准 ACP v1（<code>agy acp</code>）。连接时复用本机 <code>agy login</code> 凭据或 <code>GEMINI_API_KEY</code>。</p>
    </form>
    {saving && <p role="status">正在切换 Agent 运行时…</p>}
    {notice && !saving && !error && <p className="field-note" role="status">{notice}</p>}
    {error && <p id={errorId} className="inline-error" role="alert">{error}</p>}
  </>;
}
