import { useId, useRef, useState, type KeyboardEvent } from 'react';
import { Dialog } from '../../Dialog';
import { Icon } from '../../Icon';
import { NodeAvatar } from '../../NodeAvatar';

const nodeStates = ['待配置', '就绪', '运行中', '已归档'] as const;
type NodeState = typeof nodeStates[number];
type RosterNode = {
  id: string; name: string; role: string; model: string; state: NodeState; updatedAt: string;
};
const nodes: readonly RosterNode[] = [
  { id: 'N-126-019', name: '发布协调', role: '进度协调', model: 'Sol', state: '就绪', updatedAt: '10:48' },
  { id: 'N-126-013', name: '资料校对', role: '出处核对', model: 'Sol', state: '运行中', updatedAt: '10:42' },
  { id: 'N-126-016', name: '成果汇总', role: '结果归集', model: '未提供', state: '待配置', updatedAt: '09:55' },
  { id: 'N-126-025', name: '资料校对', role: '日期核对', model: 'Astra', state: '运行中', updatedAt: '10:35' },
  { id: 'N-126-009', name: '缺陷追踪', role: '问题记录', model: 'Sol', state: '就绪', updatedAt: '10:05' },
  { id: 'N-126-003', name: '历史汇编', role: '项目梳理', model: 'Sol', state: '已归档', updatedAt: '08:20' },
  { id: 'N-126-028', name: '结项核查', role: '交付检查', model: 'Astra', state: '已归档', updatedAt: '08:50' },
  { id: 'N-126-031', name: '引用整理', role: '参考索引', model: '未提供', state: '待配置', updatedAt: '09:42' },
];
const filters = ['全部节点', '运行中', '归档'] as const;
type Filter = typeof filters[number];
type Sort = { key: 'name' | 'updatedAt'; direction: 'ascending' | 'descending' };
const icons = { '待配置': 'settings', '就绪': 'check', '运行中': 'play', '已归档': 'folder' } as const;
const matches = (node: RosterNode, filter: Filter) =>
  filter === '全部节点' || node.state === (filter === '归档' ? '已归档' : '运行中');

function NodeStateLabel({ state }: { state: NodeState }) {
  return <span className="roster-state" data-state={state}><Icon name={icons[state]} size={14} />{state}</span>;
}

export function NodeRosterTemplateCase() {
  const id = useId();
  const [filter, setFilter] = useState<Filter>('全部节点');
  const [sort, setSort] = useState<Sort | null>(null);
  const [selected, setSelected] = useState<RosterNode | null>(null);
  const tabs = useRef<HTMLDivElement>(null);
  const previousAction = useRef<HTMLButtonElement>(null);
  const visible = nodes.filter(node => matches(node, filter));
  if (sort) {
    visible.sort((left, right) => {
      const difference = left[sort.key].localeCompare(right[sort.key], 'zh-CN');
      return sort.direction === 'ascending' ? difference : -difference;
    });
  }

  function selectFilter(next: Filter) {
    setFilter(next);
    tabs.current?.querySelectorAll('button')[filters.indexOf(next)]?.focus();
  }

  function navigateTabs(event: KeyboardEvent<HTMLButtonElement>) {
    const index = filters.indexOf(filter);
    const destinations: Record<string, number | undefined> = {
      ArrowLeft: (index + filters.length - 1) % filters.length,
      ArrowRight: (index + 1) % filters.length,
      Home: 0,
      End: filters.length - 1,
    };
    const next = destinations[event.key];
    if (next === undefined) return;
    event.preventDefault();
    selectFilter(filters[next]);
  }

  function toggleSort(key: Sort['key']) {
    setSort(previous => previous?.key === key
      ? previous.direction === 'ascending' ? { key, direction: 'descending' } : null
      : { key, direction: 'ascending' });
  }

  function dismissConfiguration() {
    setSelected(null);
    const trigger = previousAction.current;
    requestAnimationFrame(() => trigger?.focus({ preventScroll: true }));
  }

  return <div className="review-node-roster">
    <div className="roster-layout">
      <aside className="roster-summary" aria-label="项目节点状态">
        {filters.map(value => {
          const count = nodes.filter(node => matches(node, value)).length;
          return <button key={value} className="roster-summary-action" type="button" aria-pressed={filter === value}
            aria-label={`${value}，查看 ${count} 个节点`} onClick={() => selectFilter(value)}>
            <strong>{count}</strong>
            <span><b>{value}</b><small>查看 {count} 个节点</small></span>
            <Icon name="chevron" size={16} />
          </button>;
        })}
        <section className="roster-stages">
          <h2>配置与运行阶段</h2>
          <ul>{nodeStates.map(state => {
            const count = nodes.filter(node => node.state === state).length;
            return <li key={state} data-state={state}>
              <span>{state}</span>
              <span className="roster-stage-track" aria-hidden="true"><i style={{ inlineSize: `${count / nodes.length * 100}%` }} /></span>
              <span>{count}</span>
            </li>;
          })}</ul>
        </section>
      </aside>
      <section className="roster-nodes" aria-label="节点清单">
        <header className="roster-header">
          <h2>发布验收项目</h2>
          <time dateTime="2026-12-02T10:48:00+08:00">12 月 2 日 10:48 · UTC+08:00</time>
        </header>
        <div className="roster-tabs" ref={tabs} role="tablist" aria-label="节点状态">
          {filters.map((value, index) => <button key={value} className="review-button" type="button" role="tab"
            id={`${id}-tab-${index}`} aria-selected={filter === value} tabIndex={filter === value ? 0 : -1}
            aria-controls={`${id}-nodes`} onClick={() => setFilter(value)} onKeyDown={navigateTabs}>{value}</button>)}
        </div>
        <div id={`${id}-nodes`} className="roster-table-window" role="tabpanel"
          aria-labelledby={`${id}-tab-${filters.indexOf(filter)}`} tabIndex={0}>
          <table aria-label="项目节点">
            <colgroup><col className="roster-col-name" /><col /><col /><col /><col /><col className="roster-col-action" /></colgroup>
            <thead><tr>
              <th scope="col" aria-sort={sort?.key === 'name' ? sort.direction : 'none'}>
                <button type="button" onClick={() => toggleSort('name')}>节点 <Icon name="chevronDown" size={12} /></button>
              </th>
              <th scope="col">角色</th>
              <th scope="col">模型</th>
              <th scope="col">状态</th>
              <th scope="col" aria-sort={sort?.key === 'updatedAt' ? sort.direction : 'none'}>
                <button type="button" onClick={() => toggleSort('updatedAt')}>更新 <Icon name="chevronDown" size={12} /></button>
              </th>
              <th scope="col">配置</th>
            </tr></thead>
            <tbody key={filter}>{visible.map(node => <tr key={node.id}>
              <th scope="row"><div className="roster-node-name">
                <NodeAvatar name={node.name} nodeId={node.id} />
                <span>{node.name} <code>{node.id}</code></span>
              </div></th>
              <td className="roster-role">{node.role}</td>
              <td>{node.model}</td>
              <td><NodeStateLabel state={node.state} /></td>
              <td><time dateTime={`2026-12-02T${node.updatedAt}:00+08:00`}>{node.updatedAt}</time></td>
              <td><button className="review-button roster-config" type="button" aria-label={`打开配置，${node.name} ${node.id}`}
                onClick={event => { previousAction.current = event.currentTarget; setSelected(node); }}>打开配置</button></td>
            </tr>)}</tbody>
          </table>
        </div>
      </section>
    </div>
    {selected && <Dialog title="节点配置" className="roster-template-dialog" onClose={dismissConfiguration}>
      <div className="roster-dialog-identity">
        <NodeAvatar name={selected.name} nodeId={selected.id} detail />
        <div><strong>{selected.name}</strong><code>{selected.id}</code></div>
      </div>
      <dl>
        <dt>所属项目</dt><dd>发布验收项目</dd>
        <dt>角色</dt><dd>{selected.role}</dd>
        <dt>模型</dt><dd>{selected.model}</dd>
        <dt>状态</dt><dd><NodeStateLabel state={selected.state} /></dd>
      </dl>
      <button className="review-button" type="button" onClick={dismissConfiguration}>返回</button>
    </Dialog>}
  </div>;
}
