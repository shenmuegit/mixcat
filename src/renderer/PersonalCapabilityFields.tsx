import { useId, useLayoutEffect, useRef, useState, type ComponentProps, type KeyboardEvent } from 'react';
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

function CapabilityChoices<T extends { name: string; description?: string; enabled?: boolean }>({ title, noun, catalog, catalogError, selected, idOf, onChange, loading, onReload }: {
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
  const [activeId, setActiveId] = useState<string | null>(null);
  const search = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const nextFocus = useRef<{ id: string; moveFocus: boolean } | null>(null);
  const resultsId = useId();
  const errorId = useId();
  const selectedIds = new Set(selected.map(idOf));
  const catalogById = new Map(catalog?.map(item => [idOf(item), item]));
  const availableCount = [...catalogById.keys()].filter(id => !isDisabled(id)).length;
  const entries = new Map(catalogById);
  for (const item of selected) if (!entries.has(idOf(item))) entries.set(idOf(item), item);
  const idsByName = new Map<string, Set<string>>();
  for (const item of [...entries.values(), ...selected]) {
    const ids = idsByName.get(item.name) ?? new Set<string>();
    ids.add(idOf(item));
    idsByName.set(item.name, ids);
  }
  const keyword = query.trim().toLowerCase();
  const matches = [...entries.values()].filter(item => `${item.name} ${item.description ?? ''} ${idOf(item)}`.toLowerCase().includes(keyword));
  const activeIndex = expanded && activeId != null ? matches.findIndex(item => idOf(item) === activeId) : -1;
  const activeDescendant = activeIndex < 0 ? undefined : `${resultsId}-option-${activeIndex}`;
  const status = catalog ? `可用 ${availableCount} 项` : loading ? `正在读取${noun}…` : `${noun}目录暂不可用`;
  const empty = !catalog ? status : keyword ? `没有匹配的${noun}。` : `当前未发现可用${noun}。`;

  useLayoutEffect(() => {
    const request = nextFocus.current;
    nextFocus.current = null;
    if (!activeDescendant || (request && request.id !== activeId)) return;
    const focused = document.activeElement;
    if (!request && focused !== search.current && !results.current?.contains(focused)) return;
    const option = document.getElementById(activeDescendant);
    if (!option || !results.current?.contains(option)) return;
    option.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    if (request?.moveFocus) option.focus({ preventScroll: true });
  }, [activeDescendant, activeId, selected.length]);

  function unavailable(id: string) { return !loading && !catalogById.has(id); }
  function isDisabled(id: string) { return catalogById.get(id)?.enabled === false; }
  function focusSearch() { search.current?.focus({ preventScroll: true }); }
  function closeResults() { setExpanded(false); setActiveId(null); }
  function escapeResults(event: KeyboardEvent) {
    if (event.key !== 'Escape' || !expanded || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    focusSearch();
    closeResults();
  }
  function remove(id: string) { onChange(selected.filter(item => idOf(item) !== id)); }
  function toggleSelection(item: T) {
    const id = idOf(item);
    if (selectedIds.has(id)) {
      if (!catalogById.has(id)) focusSearch();
      remove(id);
    } else if (!isDisabled(id)) {
      onChange([...selected, item]);
    }
  }
  function navigateResults(event: KeyboardEvent) {
    if (event.nativeEvent.isComposing) return;
    const fromSearch = event.target === search.current;
    const fromOption = event.target instanceof HTMLElement && event.target.getAttribute('role') === 'option';
    if (event.key === 'Escape' && fromSearch) { escapeResults(event); return; }
    if ((event.key === 'Enter' && (fromSearch || fromOption)) || (event.key === ' ' && fromOption)) {
      event.preventDefault();
      if (activeIndex >= 0) toggleSelection(matches[activeIndex]);
      else setExpanded(true);
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const index = fromSearch || fromOption ? activeIndex : -1;
    const next = event.key === 'ArrowDown' ? index + 1 : index < 0 ? matches.length - 1 : index - 1;
    setExpanded(true);
    if (matches[next]) {
      const id = idOf(matches[next]);
      nextFocus.current = { id, moveFocus: !fromSearch };
      setActiveId(id);
    } else if (fromOption && index === 0 && event.key === 'ArrowUp') {
      focusSearch();
      setActiveId(null);
    }
  }

  return <fieldset className="tools-field capability-group"
    onKeyDown={event => { if (event.target !== search.current) escapeResults(event); }}
    onBlur={event => {
      const next = event.relatedTarget;
      if (next !== search.current && !results.current?.contains(next)) setActiveId(null);
    }}>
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
      value={query} onChange={value => { setQuery(value); setActiveId(null); setExpanded(true); }} controls={resultsId}
      combobox={{ expanded, activeDescendant }}
      onFocus={() => setExpanded(true)} onKeyDown={navigateResults} placeholder="搜索名称、说明或来源">
      <button type="button" className="capability-disclosure" aria-label={`${expanded ? '收起' : '展开'}${noun}结果`} aria-expanded={expanded} aria-controls={resultsId}
        onKeyDown={navigateResults} onClick={() => { if (expanded) closeResults(); else setExpanded(true); }}><Icon name="chevronDown" size={16} strokeWidth={2} /></button>
    </SearchField>
    {selected.length > 0 && <div className="capability-chips" role="group" aria-label={`已选${noun}`}>
      {selected.map(item => {
        const id = idOf(item);
        const missing = unavailable(id), disabled = isDisabled(id);
        const showId = (idsByName.get(item.name)?.size ?? 0) > 1 || missing || disabled;
        const label = showId ? `${item.name}（${id}）` : item.name;
        return <RemovableTag key={id} title={`${item.name} · ${id}`} removeLabel={`移除${noun} ${label}`} onRemove={() => { remove(id); search.current?.focus(); }}>
          <span className="capability-chip-label">{item.name}</span>
          {showId && <small className="capability-chip-source">{id}</small>}
          {missing && <span className="capability-unavailable">目录暂不可用</span>}
          {disabled && <span className="capability-unavailable">{noun}已停用</span>}
        </RemovableTag>;
      })}
    </div>}
    <div ref={results} className="capability-list" hidden={!expanded} inert={!expanded}>
      <div id={resultsId} role="listbox" aria-label={`${noun}搜索结果`} aria-multiselectable="true" onKeyDown={navigateResults}>
        {matches.map((item, index) => {
          const id = idOf(item);
          const picked = selectedIds.has(id), disabled = isDisabled(id);
          return <button type="button" key={id} id={`${resultsId}-option-${index}`} className="tool-choice" role="option"
            aria-selected={picked} aria-disabled={disabled && !picked || undefined} data-active={index === activeIndex || undefined} tabIndex={-1}
            onFocus={() => setActiveId(id)} onMouseDown={event => { if (event.button === 0) event.preventDefault(); }}
            onClick={() => { focusSearch(); setActiveId(id); toggleSelection(item); }}>
            <span className="capability-mark" aria-hidden="true" />
            <span className="capability-choice-copy">
              <span className="capability-choice-heading"><strong>{item.name}</strong><span className="capability-source" title={id}>{id}</span></span>
              {item.description && <small>{item.description}</small>}
              {unavailable(id) && <small className="capability-unavailable">目录暂不可用 · 已保留</small>}
              {disabled && <small className="capability-unavailable">{noun}已停用</small>}
            </span>
          </button>;
        })}
      </div>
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
