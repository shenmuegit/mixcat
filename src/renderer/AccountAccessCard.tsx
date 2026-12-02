import { useCallback, useId, useRef } from 'react';
import { Icon } from './Icon';

type AccessPhase = 'idle' | 'opening' | 'waiting' | 'authenticated';

export function AccountAccessCard({
  title, actionLabel, phase, identity, error, disabled = false, hidden = false, settings = false,
  appearance = 'primary', onLogin, onCancel,
}: {
  title: string;
  actionLabel: string;
  phase: AccessPhase;
  identity?: string | null;
  error?: string | null;
  disabled?: boolean;
  hidden?: boolean;
  settings?: boolean;
  appearance?: 'primary' | 'secondary';
  onLogin(): void;
  onCancel?(): void;
}) {
  const id = useId();
  const primary = useRef<HTMLButtonElement>(null);
  const cancelFocus = useCallback((button: HTMLButtonElement | null) => {
    if (!button) return;
    return () => {
      if (document.activeElement === button) primary.current?.focus({ preventScroll: true });
    };
  }, []);
  const locked = disabled || phase !== 'idle';
  const label = {
    idle: actionLabel, opening: '正在打开授权…', waiting: '等待授权…', authenticated: '已登录',
  }[phase];
  const notice = error ?? {
    idle: '尚未登录',
    opening: '正在打开浏览器。',
    waiting: '请在浏览器完成授权。',
    authenticated: identity || '授权已确认。',
  }[phase];
  return <section className={settings ? 'account-settings account-access' : 'account-access'}
    aria-labelledby={`${id}-title`} hidden={hidden} data-phase={phase}>
    <h2 id={`${id}-title`}>{title}</h2>
    <div className="account-access-status" id={`${id}-status`} aria-live="polite" aria-atomic="true">
      <p key={notice} data-error={error ? '' : undefined}>{notice}</p>
    </div>
    <footer className="account-access-actions">
      <button ref={primary} type="button" className="account-access-login" data-appearance={appearance}
        aria-disabled={locked} aria-describedby={`${id}-status`}
        onClick={() => { if (!locked) onLogin(); }}>
        <Icon name={phase === 'authenticated' ? 'check' : 'account'} size={16} />
        {label}
      </button>
      {phase === 'waiting' && onCancel && <button ref={cancelFocus} type="button" className="account-access-cancel" disabled={disabled}
        onClick={() => { primary.current?.focus({ preventScroll: true }); onCancel(); }}>取消登录</button>}
    </footer>
  </section>;
}
