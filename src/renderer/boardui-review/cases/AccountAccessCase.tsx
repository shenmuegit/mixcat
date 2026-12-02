import { useState } from 'react';
import { AccountAccessCard } from '../../AccountAccessCard';
import type { ReviewCase } from '../types';
import './account-access-case.css';

const providers = [
  { id: 'codex', name: 'Codex', appearance: 'primary' },
  { id: 'sample', name: '示例提供方', appearance: 'secondary' },
] as const;

function AccountAccessSample() {
  const [provider, setProvider] = useState<(typeof providers)[number]>(providers[0]);
  const [phase, setPhase] = useState<'idle' | 'waiting' | 'authenticated'>('idle');
  const [error, setError] = useState<string | null>(null);

  function endRequest(message?: string) {
    setPhase(message ? 'idle' : 'authenticated');
    setError(message ?? null);
  }

  return <div className="review-account-access">
    <div className="review-account-access-providers" role="group" aria-label="选择提供方样例">
      {providers.map(option => <button key={option.id} type="button" className="review-button"
        aria-pressed={provider.id === option.id} onClick={() => {
          if (provider.id === option.id) return;
          setProvider(option);
          setPhase('idle');
          setError(null);
        }}>{option.name}</button>)}
    </div>
    <AccountAccessCard title={`${provider.name}账号`} actionLabel={`登录 ${provider.name}`}
      phase={phase} identity="样例账号已授权" error={error} appearance={provider.appearance}
      onLogin={() => { setError(null); setPhase('waiting'); }}
      onCancel={() => endRequest('已取消样例授权，可以重试。')} />
    {phase === 'waiting' && <div className="review-account-access-replies" role="group" aria-label="模拟授权回执">
      <button type="button" className="review-button" onClick={() => endRequest()}>模拟授权成功</button>
      <button type="button" className="review-button" onClick={() => endRequest('样例授权未完成，请重试。')}>模拟授权失败</button>
    </div>}
  </div>;
}

export const accountAccessCase: ReviewCase = {
  entryId: 51, caseId: 'social-button', title: '授权按钮样例',
  render: () => <AccountAccessSample />,
};
