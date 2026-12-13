import { useEffect, useId, useRef, useState } from 'react';
import { EngineAutostartPreference } from './engine-autostart-preference';

function messageOf(error: unknown) { return error instanceof Error ? error.message : String(error); }

export function EngineAutostartSettings({ active }: { active: boolean }) {
  const [preference] = useState(() => new EngineAutostartPreference(() => window.mixcat));
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);
  const descriptionId = useId();
  const errorId = useId();

  async function readState() {
    const current = ++request.current;
    setLoading(true); setSaving(false); setError(null);
    try {
      if (!window.mixcat?.getEngineAutostart) throw new Error('当前客户端不支持引擎登录启动设置。');
      const actual = await preference.read();
      if (request.current === current) setEnabled(actual);
    } catch (failure) {
      if (request.current === current) { setEnabled(null); setError(`无法读取引擎登录启动设置：${messageOf(failure)}`); }
    } finally {
      if (request.current === current) setLoading(false);
    }
  }

  useEffect(() => {
    if (active) void readState();
    return () => { request.current++; };
  }, [active]);

  async function changeEnabled(wanted: boolean) {
    const current = ++request.current;
    setSaving(true); setError(null);
    try {
      if (!window.mixcat?.setEngineAutostart) throw new Error('当前客户端不支持引擎登录启动设置。');
      const actual = await preference.save(wanted);
      if (request.current === current) setEnabled(actual);
    } catch (failure) {
      if (request.current !== current) return;
      setError(`引擎登录启动设置未保存：${messageOf(failure)}`);
      try {
        const actual = await preference.read();
        if (request.current === current) setEnabled(actual);
      } catch {
        if (request.current === current) setEnabled(null);
      }
    } finally {
      if (request.current === current) setSaving(false);
    }
  }

  return <>
    <label className="engine-autostart-control">
      <input type="checkbox" role="switch" checked={enabled === true} disabled={enabled === null || loading || saving}
        aria-describedby={`${descriptionId}${error ? ` ${errorId}` : ''}`} onChange={event => void changeEnabled(event.target.checked)} />
      <span>登录时启动引擎</span>
    </label>
    <p className="muted" id={descriptionId}>登录系统后自动运行引擎，按计划执行已配置的任务。关闭此选项后仍可手动打开工作台。</p>
    {(loading || enabled === null && !error || saving) && <p role="status">{saving ? '正在保存…' : '正在读取系统设置…'}</p>}
    {error && <div><p className="inline-error" id={errorId} role="alert">{error}</p>
      <button type="button" className="button secondary" disabled={loading || saving} onClick={() => void readState()}>重新读取</button></div>}
  </>;
}
