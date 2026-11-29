import { useId, useRef, useState, type ComponentProps, type KeyboardEvent } from 'react';
import type { FeedCapabilities } from '../shared/feed';
import type { CapabilityCatalog } from '../shared/types';
import { workflowDefaultReasoningEffort } from '../shared/reasoning';
import { Icon } from './Icon';
import { RemovableTag } from './RemovableTag';
import { SearchField } from './SearchField';

function CapabilitySelect({ children, ...props }: ComponentProps<'select'>) {
  return <span className="capability-select-control">
    <select {...props}>{children}</select><Icon name="chevronDown" size={16} strokeWidth={2} />
  </span>;
}

function CapabilityChoices<T extends { name: string; description?: string }>({ title, noun, catalog, catalogError, selected, idOf, onChange, loading, onReload }: {
  title: string;
  noun: string;
  catalog?: T[];
  catalogError?: string;
  selected: T[];
  idOf(item: T): string;
  onChange(items: T[]): void;
  loading?: boolean;
  onReload?(): void;
}) {
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const resultsId = useId();
  const errorId = useId();
  const selectedIds = new Set(selected.map(idOf));
  const available = new Map(catalog?.map(item => [idOf(item), item]));
  const entries = new Map(available);
  for (const item of selected) if (!entries.has(idOf(item))) entries.set(idOf(item), item);
  const idsByName = new Map<string, Set<string>>();
  for (const item of [...entries.values(), ...selected]) {
    const ids = idsByName.get(item.name) ?? new Set<string>();
    ids.add(idOf(item));
    idsByName.set(item.name, ids);
  }
  const keyword = query.trim().toLowerCase();
  const matches = [...entries.values()].filter(item => `${item.name} ${item.description ?? ''} ${idOf(item)}`.toLowerCase().includes(keyword));
  const status = catalog ? `可用 ${available.size} 项` : loading ? `正在读取${noun}…` : `${noun}目录暂不可用`;
  const empty = !catalog ? status : keyword ? `没有匹配的${noun}。` : `当前未发现可用${noun}。`;

  function unavailable(id: string) { return !loading && !available.has(id); }
  function focusSearch() { search.current?.focus({ preventScroll: true }); }
  function remove(id: string) { onChange(selected.filter(item => idOf(item) !== id)); }
  function updateSelection(item: T, checked: boolean) {
    if (checked) onChange([...selected, item]);
    else remove(idOf(item));
  }
  function navigateResults(event: KeyboardEvent) {
    if (event.nativeEvent.isComposing) return;
    const fromSearch = event.target === search.current;
    if (event.key === 'Escape' && expanded) {
      event.preventDefault();
      event.stopPropagation();
      focusSearch();
      setExpanded(false);
      return;
    }
    if (fromSearch && event.key === 'Enter') {
      event.preventDefault();
      setExpanded(true);
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const choices = Array.from(results.current?.querySelectorAll<HTMLInputElement>('input[type=checkbox]') ?? []);
    const index = choices.findIndex(input => input === event.target);
    const next = event.key === 'ArrowDown' ? choices[index + 1] : choices[index < 0 ? choices.length - 1 : index - 1];
    if (!expanded) {
      setExpanded(true);
      requestAnimationFrame(() => next?.focus());
    } else if (next) next.focus();
    else if (index === 0 && event.key === 'ArrowUp') focusSearch();
  }

  return <fieldset className="tools-field capability-group">
    <legend>{title} <span className="field-note">已选 {selected.length}</span></legend>
    <div className="capability-summary">
      <span role="status">{status}</span>
      {onReload && <button type="button" className="text-button capability-reload" disabled={loading}
        aria-describedby={catalogError ? errorId : undefined} onClick={onReload}>
        {loading && <span className="capability-spinner" aria-hidden="true" />}
        {loading ? '正在读取能力…' : catalogError ? '重试' : '刷新可用能力'}
      </button>}
    </div>
    {catalogError && <p id={errorId} className="capability-refresh-error" role="alert">读取能力失败：{catalogError}</p>}
    <SearchField className="capability-search-box" inputRef={search} label={`搜索${noun}`} clearLabel={`清除${noun}搜索`}
      value={query} onChange={value => { setQuery(value); setExpanded(true); }} controls={resultsId}
      onFocus={() => setExpanded(true)} onKeyDown={navigateResults} placeholder="搜索名称、说明或来源">
      <button type="button" className="capability-disclosure" aria-label={`${expanded ? '收起' : '展开'}${noun}结果`} aria-expanded={expanded} aria-controls={resultsId}
        onKeyDown={navigateResults} onClick={() => setExpanded(current => !current)}><Icon name="chevronDown" size={16} strokeWidth={2} /></button>
    </SearchField>
    {selected.length > 0 && <div className="capability-chips" role="group" aria-label={`已选${noun}`}>
      {selected.map(item => {
        const id = idOf(item);
        const showId = (idsByName.get(item.name)?.size ?? 0) > 1 || unavailable(id);
        const label = showId ? `${item.name}（${id}）` : item.name;
        return <RemovableTag key={id} title={`${item.name} · ${id}`} removeLabel={`移除${noun} ${label}`} onRemove={() => { remove(id); search.current?.focus(); }}>
          <span className="capability-chip-label">{item.name}</span>
          {showId && <small className="capability-chip-source">{id}</small>}
          {unavailable(id) && <span className="capability-unavailable">目录暂不可用</span>}
        </RemovableTag>;
      })}
    </div>}
    <div ref={results} id={resultsId} className="capability-list" role="group" aria-label={`${noun}搜索结果`} hidden={!expanded} inert={!expanded} onKeyDown={navigateResults}>
      {matches.map(item => {
        const id = idOf(item);
        const checked = selectedIds.has(id);
        return <label key={id} className="tool-choice">
          <input type="checkbox" checked={checked} onChange={event => updateSelection(item, event.target.checked)} onKeyDown={event => {
            if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
            event.preventDefault();
            updateSelection(item, !checked);
          }} />
          <span className="capability-choice-copy">
            <strong>{item.name}</strong>
            <span className="capability-source" title={id}>{id}</span>
            {item.description && <small>{item.description}</small>}
            {unavailable(id) && <small className="capability-unavailable">目录暂不可用 · 已保留</small>}
          </span>
        </label>;
      })}
      {!matches.length && <p className="capability-empty" role="status">{empty}</p>}
    </div>
  </fieldset>;
}

export function PersonalCapabilityFields({ node, catalog, catalogError, loading, onChange, onReload, hideReasoningDescription, modelSource }: { node: FeedCapabilities & { id: string }; catalog?: CapabilityCatalog | null; catalogError?: string; loading?: boolean; onChange(patch: Partial<FeedCapabilities>): void; onReload?(): void; hideReasoningDescription?: boolean; modelSource?: string }) {
  const [reasoningReset, setReasoningReset] = useState<{ nodeId: string; model: string; effort: string } | null>(null);
  const model = catalog?.models.find(model => model.id === node.model);
  const defaultEffort = workflowDefaultReasoningEffort(model);
  const defaultLabel = defaultEffort === 'max' ? '默认（max）' : `模型默认${defaultEffort ? `（${defaultEffort}）` : ''}`;
  const reasoningOptions = model?.supportedReasoningEfforts ?? [];
  const selectedReasoning = reasoningOptions.find(option => option.reasoningEffort === node.reasoningEffort);
  function changeModel(value: string) {
    const supported = catalog?.models.find(model => model.id === value)?.supportedReasoningEfforts;
    if (node.model !== value && node.reasoningEffort && supported && !supported.some(option => option.reasoningEffort === node.reasoningEffort)) {
      setReasoningReset({ nodeId: node.id, model: value, effort: node.reasoningEffort });
      onChange({ model: value, reasoningEffort: null });
    } else { setReasoningReset(null); onChange({ model: value }); }
  }
  return <>
    <div className="capability-parameters">
      <label>模型<CapabilitySelect aria-label="模型" title={model?.name ?? node.model ?? undefined} required value={node.model ?? ''} onChange={event => changeModel(event.target.value)}>
        <option value="" disabled hidden>{loading ? '正在读取模型…' : '选择模型'}</option>
        {node.model && !catalog?.models.some(m => m.id === node.model) && <option value={node.model}>{node.model}</option>}
        {catalog?.models.map(model => <option key={model.id} value={model.id}>{model.name}{model.isDefault ? ' · 默认' : ''}</option>)}
      </CapabilitySelect>{node.model && modelSource && <span className="field-note">{modelSource}</span>}
        {!catalog?.models.length && <span className="field-note">{loading ? '正在读取模型…' : '未获取到可用模型，请刷新重试。'}</span>}</label>
      <label>思考强度<CapabilitySelect aria-label="思考强度" value={node.reasoningEffort ?? ''} onChange={event => { setReasoningReset(null); onChange({ reasoningEffort: event.target.value || null }); }}>
        <option value="">{defaultLabel}</option>
        {node.reasoningEffort && !selectedReasoning && <option value={node.reasoningEffort}>{node.reasoningEffort} · 已保存</option>}
        {reasoningOptions.map(option => <option key={option.reasoningEffort} value={option.reasoningEffort}>{option.reasoningEffort}</option>)}
      </CapabilitySelect>{!hideReasoningDescription && selectedReasoning?.description && <span className="field-note">{selectedReasoning.description}</span>}
        {reasoningReset?.nodeId === node.id && reasoningReset.model === node.model && !node.reasoningEffort && <span className="field-note" role="status">新模型不支持思考强度「{reasoningReset.effort}」，已切换为{defaultLabel}。</span>}
        {node.reasoningEffort && !selectedReasoning && <span className="field-note" role="status">{model?.supportedReasoningEfforts ? '当前模型不支持已保存的思考强度，请重新选择。' : '无法验证已保存的思考强度，原生目录暂不可用；已保留当前选择。'}</span>}
        {!node.reasoningEffort && !reasoningOptions.length && <span className="field-note">{loading ? '正在读取思考强度…' : node.model ? '当前模型未提供思考强度选项，使用模型默认。' : '选择模型后读取可用思考强度。'}</span>}
      </label>
    </div>
    {!catalogError && !loading && catalog?.errors.map(error => <p key={error} className="field-note" role="status">{error}</p>)}
    <CapabilityChoices key={`${node.id}-skills`} title="Skills" noun="技能" catalog={catalog?.skills} catalogError={catalogError} selected={node.skills ?? []} idOf={item => item.path}
      loading={loading} onReload={onReload} onChange={items => onChange({ skills: items.map(({ name, path }) => ({ name, path })) })} />
    <CapabilityChoices key={`${node.id}-plugins`} title="插件" noun="插件" catalog={catalog?.plugins} selected={node.plugins ?? []} idOf={item => item.id}
      loading={loading} onChange={items => onChange({ plugins: items.map(({ name, id }) => ({ name, id })) })} />
  </>;
}
