import { useLayoutEffect, useRef, useState } from 'react';
import { Icon } from '../../Icon';

const capabilities = [
  { id: 'CAP-042-01', name: '文档检索', source: '项目技能', unavailable: null },
  { id: 'CAP-042-02', name: '日志摘要', source: '内置插件', unavailable: null },
  { id: 'CAP-042-03', name: '日志归档', source: '工作区插件', unavailable: '当前项目未授予归档权限。' },
];

export function CapabilityCheckboxCase() {
  const [query, setQuery] = useState('');
  const [selection, setSelection] = useState<Set<string>>(() => new Set(['CAP-042-01']));
  const group = useRef<HTMLInputElement>(null);
  const keyword = query.trim().toLocaleLowerCase();
  const results = capabilities.filter(capability =>
    [capability.name, capability.source, capability.id].some(value => value.toLocaleLowerCase().includes(keyword)));
  const eligible = results.filter(capability => !capability.unavailable);
  const selectedInScope = eligible.filter(capability => selection.has(capability.id)).length;
  const all = eligible.length > 0 && selectedInScope === eligible.length;
  const partial = selectedInScope > 0 && !all;

  useLayoutEffect(() => {
    if (group.current) group.current.indeterminate = partial;
  }, [partial]);

  function update(ids: string[], checked: boolean) {
    setSelection(previous => {
      const next = new Set(previous);
      for (const id of ids) {
        if (checked) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }

  return <section className="review-capability-checks" aria-label="模板能力">
    <label className="review-search">
      <Icon name="search" size={16} />
      <input type="search" aria-label="搜索能力" placeholder="搜索名称、来源或编号" value={query}
        onChange={event => setQuery(event.target.value)} />
    </label>
    <div className="capability-check-scope">
      <label>
        <input ref={group} className="capability-check-input" type="checkbox" checked={all}
          disabled={!eligible.length} aria-describedby="capability-check-range"
          onChange={event => update(eligible.map(capability => capability.id), event.target.checked)} />
        <span>选择当前结果</span>
      </label>
      <span id="capability-check-range">当前 {results.length} 项 · 可选 {eligible.length} 项</span>
    </div>
    {results.length ? <ul className="capability-check-list">
      {results.map(capability => <li key={capability.id}>
        <label>
          <input className="capability-check-input" type="checkbox" checked={selection.has(capability.id)}
            disabled={!!capability.unavailable} aria-label={capability.name}
            aria-describedby={capability.id} onChange={event => update([capability.id], event.target.checked)} />
          <span>
            <strong>{capability.name}</strong>
            <small id={capability.id}>{capability.source} · {capability.id}{capability.unavailable && ` · ${capability.unavailable}`}</small>
          </span>
        </label>
      </li>)}
    </ul> : <p className="capability-check-empty">没有符合搜索条件的能力。</p>}
    <p className="capability-check-selection" role="status">
      <span>已选 {selection.size} 项</span>
      {capabilities.filter(capability => selection.has(capability.id)).map(capability =>
        <span key={capability.id}>{capability.name} <code>{capability.id}</code></span>)}
    </p>
  </section>;
}
