import { useEffect, useId, useState } from 'react';
import { Icon } from '../../Icon';
import type { ReviewCase } from '../types';
import './settings-cases.css';

const sampleResponseDelay = 450;

type PreparationStatus = 'available' | 'needs-installation' | 'failed' | 'prepared';
type Capability = { id: string; name: string; source: string; status: PreparationStatus };
type Preparation = { ids: string[]; retry: boolean };
type PreparationResult = { preparedCount: number; failedIds: string[] };

const sampleCapabilities: Capability[] = [
  { id: 'document-search', name: '项目文档检索', source: '内置能力', status: 'available' },
  { id: 'browser-tools', name: '浏览器操作', source: '模板推荐', status: 'needs-installation' },
  { id: 'file-review', name: '文件校对', source: '模板推荐', status: 'failed' },
];

const preparationLabels: Record<PreparationStatus, string> = {
  available: '可用',
  'needs-installation': '需安装',
  failed: '未完成',
  prepared: '已准备',
};

function CapabilityPreparationCase({ reducedMotion }: { reducedMotion: boolean }) {
  const id = useId();
  const [capabilities, setCapabilities] = useState(sampleCapabilities);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [preparation, setPreparation] = useState<Preparation | null>(null);
  const [result, setResult] = useState<PreparationResult | null>(null);
  const selectedUnfinished = capabilities.filter(item => selectedIds.includes(item.id) && item.status !== 'prepared');
  const retryIds = selectedUnfinished.filter(item => item.status === 'failed').map(item => item.id);

  useEffect(() => {
    if (!preparation) return;
    const timer = window.setTimeout(() => {
      const failedIds = preparation.ids.filter(itemId => itemId === 'file-review' && !preparation.retry);
      setCapabilities(current => current.map(item => {
        if (!preparation.ids.includes(item.id)) return item;
        return { ...item, status: failedIds.includes(item.id) ? 'failed' : 'prepared' };
      }));
      setResult({ preparedCount: preparation.ids.length - failedIds.length, failedIds });
      setPreparation(null);
    }, sampleResponseDelay);
    return () => window.clearTimeout(timer);
  }, [preparation]);

  function changeSelection(itemId: string, checked: boolean) {
    setSelectedIds(current => checked ? [...current, itemId] : current.filter(selectedId => selectedId !== itemId));
  }

  const preparing = preparation !== null;
  const feedback = preparation
    ? preparation.retry ? '正在重试未完成项…' : '正在准备所选能力…'
    : result && (result.failedIds.length > 0
      ? `准备未完成，${result.failedIds.length} 项可重试。`
      : `准备完成，已准备 ${result.preparedCount} 项。`);

  return (
    <section className="review-settings" data-reduced-motion={reducedMotion} aria-labelledby={`${id}-heading`}>
      <h2 id={`${id}-heading`}>准备模板能力</h2>
      <ul className="review-settings-capabilities" aria-label="可选模板能力" aria-busy={preparing}>
        {capabilities.map(item => {
          const nameId = `${id}-${item.id}-name`;
          const detailId = `${id}-${item.id}-detail`;
          const failureId = `${id}-${item.id}-failure`;
          const checked = selectedIds.includes(item.id);
          const failed = item.status === 'failed';
          const description = failed ? `${detailId} ${failureId}` : detailId;
          return (
            <li key={item.id}>
              <label className="review-settings-capability" data-selected={checked}>
                <span className="review-settings-copy">
                  <span id={nameId} className="review-settings-label">{item.name}</span>
                  <span id={detailId} className="review-settings-detail">
                    {item.source}<span aria-hidden="true"> · </span>
                    <span data-status={item.status}>{preparationLabels[item.status]}</span>
                  </span>
                </span>
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={preparing}
                  aria-labelledby={nameId}
                  aria-describedby={description}
                  onChange={event => changeSelection(item.id, event.currentTarget.checked)}
                />
              </label>
              {failed && (
                <p id={failureId} className="review-settings-failure">
                  {result?.failedIds.includes(item.id) ? `${item.name}准备失败，样例准备中断。` : '上次准备中断，选中后可重试。'}
                </p>
              )}
            </li>
          );
        })}
      </ul>
      <p className="review-settings-feedback" role="status" data-status={preparing ? undefined : result?.failedIds.length ? 'failed' : 'saved'}>
        {feedback}
      </p>
      <footer className="review-settings-actions">
        <span className="review-settings-detail">已选 {selectedIds.length} 项</span>
        <button type="button" disabled={preparing || !retryIds.length} onClick={() => setPreparation({ ids: retryIds, retry: true })}>
          重试未完成项
        </button>
        <button
          type="button"
          className="review-settings-primary"
          disabled={preparing || !selectedUnfinished.length}
          onClick={() => setPreparation({ ids: selectedUnfinished.map(item => item.id), retry: false })}
        >
          准备所选能力
        </button>
      </footer>
    </section>
  );
}

const preferences = {
  switch: { title: '显示辅助说明', storageKey: 'mixcat.boardui-review.settings.helper-notes' },
  'switch-card': { title: '显示操作提示', storageKey: 'mixcat.boardui-review.settings.operation-hints' },
};

type SavedPreference = { value: boolean; confirmed: boolean };
type PreferenceSave = { value: boolean; shouldFail: boolean };

function readPreference(key: string): SavedPreference {
  try {
    return { value: window.localStorage.getItem(key) === 'true', confirmed: true };
  } catch {
    return { value: false, confirmed: false };
  }
}

function AppearancePreferenceCase({ variant, reducedMotion }: { variant: keyof typeof preferences; reducedMotion: boolean }) {
  const id = useId();
  const { title, storageKey } = preferences[variant];
  const card = variant === 'switch-card';
  const [saved, setSaved] = useState(() => readPreference(storageKey));
  const [save, setSave] = useState<PreferenceSave | null>(null);
  const [saveResult, setSaveResult] = useState<'saved' | 'error' | null>(null);
  const [failNextSave, setFailNextSave] = useState(false);
  const [helperNotesEnabled, setHelperNotesEnabled] = useState(true);
  const checked = save?.value ?? saved.value;
  const unavailable = card && !helperNotesEnabled;
  const saving = save !== null;

  useEffect(() => {
    if (!save) return;
    const timer = window.setTimeout(() => {
      try {
        if (save.shouldFail) throw new Error('模拟保存失败');
        window.localStorage.setItem(storageKey, String(save.value));
        setSaved({ value: save.value, confirmed: true });
        setSaveResult('saved');
      } catch {
        const stored = readPreference(storageKey);
        setSaved(current => stored.confirmed ? stored : { ...current, confirmed: false });
        setSaveResult('error');
      }
      setSave(null);
    }, sampleResponseDelay);
    return () => window.clearTimeout(timer);
  }, [save, storageKey]);

  function savePreference(value: boolean) {
    if (saving || unavailable) return;
    setSave({ value, shouldFail: failNextSave });
    setFailNextSave(false);
  }

  let status = '';
  if (saving) status = '正在保存…';
  else if (saveResult === 'saved') status = '已保存';
  else if (saveResult === 'error') status = saved.confirmed ? '保存失败，已恢复上次保存的设置。' : '保存未确认，暂时无法读取已保存的设置。';
  else if (!saved.confirmed) status = '暂时无法读取已保存的设置。';

  const titleId = `${id}-title`;
  const descriptionId = `${id}-description`;
  const statusId = `${id}-status`;
  const requirementId = `${id}-requirement`;
  const descriptionIds = [descriptionId, unavailable && requirementId, status && statusId].filter(Boolean).join(' ');

  return (
    <section className="review-settings" data-reduced-motion={reducedMotion} aria-labelledby={`${id}-heading`}>
      <h2 id={`${id}-heading`}>外观</h2>
      <label className={`review-settings-switch-row${card ? ' review-settings-switch-card' : ''}`} data-unavailable={unavailable}>
        {card && <span className="review-settings-switch-icon"><Icon name="sparkles" size={24} /></span>}
        <span className="review-settings-copy">
          <span id={titleId} className="review-settings-label">{title}</span>
          {card ? <span id={descriptionId} className="review-settings-detail">在辅助说明中显示常用操作的简短提示。</span>
            : <span id={descriptionId} className="review-settings-detail">{checked ? '开启' : '关闭'}</span>}
          {unavailable && <span id={requirementId} className="review-settings-detail">启用辅助说明后，可使用此设置。</span>}
        </span>
        <span className="review-settings-switch-control">
          <input
            type="checkbox"
            role="switch"
            checked={checked}
            disabled={unavailable}
            aria-disabled={saving || undefined}
            aria-labelledby={titleId}
            aria-describedby={descriptionIds}
            onChange={event => savePreference(event.currentTarget.checked)}
          />
          <span className="review-settings-switch-track" aria-hidden="true" />
        </span>
      </label>
      <p
        id={statusId}
        className="review-settings-feedback"
        role="status"
        data-status={saving ? undefined : saveResult ?? undefined}
      >
        {status}
      </p>
      <div className="review-settings-controls" role="group" aria-label="样例条件">
        {card && (
          <label>
            <input
              type="checkbox"
              checked={helperNotesEnabled}
              disabled={saving}
              onChange={event => setHelperNotesEnabled(event.currentTarget.checked)}
            />
            辅助说明已启用
          </label>
        )}
        <label>
          <input type="checkbox" checked={failNextSave} onChange={event => setFailNextSave(event.currentTarget.checked)} />
          模拟下次保存失败
        </label>
      </div>
    </section>
  );
}

export const settingsCases: ReviewCase[] = [
  {
    entryId: 43,
    caseId: 'checkbox-card',
    title: '复选项卡片',
    render: ({ reducedMotion }) => <CapabilityPreparationCase reducedMotion={reducedMotion} />,
  },
  {
    entryId: 46,
    caseId: 'switch',
    title: '切换开关',
    render: ({ reducedMotion }) => <AppearancePreferenceCase key="switch" variant="switch" reducedMotion={reducedMotion} />,
  },
  {
    entryId: 47,
    caseId: 'switch-card',
    title: '带说明的切换行',
    render: ({ reducedMotion }) => <AppearancePreferenceCase key="switch-card" variant="switch-card" reducedMotion={reducedMotion} />,
  },
];
