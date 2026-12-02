import { useEffect, useState, type UIEvent } from 'react';

export function updateScrollEdge({ currentTarget }: UIEvent<HTMLElement>) {
  const distance = Math.max(0, currentTarget.scrollTop);
  currentTarget.style.setProperty('--scroll-edge-opacity', String(Math.min(distance / 24, 1)));
  currentTarget.toggleAttribute('data-scrolled', distance > 0);
}

export function ReadingStatus({ label }: { label: string }) {
  const [message, setMessage] = useState('');
  useEffect(() => {
    if (!label) { setMessage(''); return; }
    let publish = 0;
    // Give a newly visible live region a frame to enter the accessibility tree.
    const mount = requestAnimationFrame(() => { publish = requestAnimationFrame(() => setMessage(label)); });
    return () => { cancelAnimationFrame(mount); cancelAnimationFrame(publish); };
  }, [label]);
  return <span className="reading-status visually-hidden" role="status" aria-atomic="true">{label === message ? message : ''}</span>;
}

export function ReadingPlaceholder({ kind }: { kind: 'document' | 'body' | 'list' }) {
  return <div className="reading-placeholder" data-kind={kind} aria-hidden="true">
    <div className="reading-placeholder-lines">
      {kind === 'document' && <span className="reading-placeholder-title" />}
      <span /><span /><span />
    </div>
  </div>;
}

export function ReadingFailure({ message, retryLabel, onRetry, compact = false }: {
  message: string; retryLabel: string; onRetry(): void; compact?: boolean;
}) {
  const reason = message.replace(/^(?:Error:\s*)?Error invoking remote method '[^']+':\s*/, '').replace(/^(?:Error:\s*)+/, '');
  return <span className="reading-failure" data-compact={compact || undefined}>
    <span role="alert" title={compact ? reason : undefined}>{reason}</span>
    <button type="button" className="text-button" onClick={onRetry} aria-label={retryLabel}>{compact ? '重试' : retryLabel}</button>
  </span>;
}
