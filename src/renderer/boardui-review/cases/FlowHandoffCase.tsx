import { useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { MatrixDetail, MetricPlotChange, type MetricSelection } from './MetricMatrixParts';
import {
  flowTimeZone, handoffMetrics, handoffNodes, handoffScopes, percentage, ratioLabel, recordTime,
  type HandoffDirection, type HandoffNode, type HandoffRecord,
} from './flow-metric-data';

type Role = 'from' | 'to';
type NodeId = HandoffNode['id'];
type Highlight = { role: Role; id: NodeId } | { role: 'direction'; id: string };
const plotHeight = 200;
const roleLabel = { from: '发送方', to: '接收方' };

function nodeName(node: HandoffNode) {
  return node.name + (node.archived ? '（已归档）' : '');
}

function directionName(direction: HandoffDirection) {
  return direction.from.name + ' → ' + direction.to.name;
}

function connected(direction: HandoffDirection, highlight: Highlight) {
  return highlight.role === 'direction' ? direction.id === highlight.id : direction[highlight.role].id === highlight.id;
}

function plotHandoffs(directions: HandoffDirection[]) {
  const totals: Record<Role, Map<NodeId, number>> = { from: new Map(), to: new Map() };
  for (const direction of directions) for (const role of ['from', 'to'] as const) {
    const node = direction[role].id;
    totals[role].set(node, (totals[role].get(node) ?? 0) + direction.records.length);
  }
  const nodes = handoffNodes.filter(node => totals.from.has(node.id) || totals.to.has(node.id));
  const positions = new Map(nodes.map((node, index) => [
    node.id, 42 + (index + 0.5) * (plotHeight - 44) / nodes.length,
  ]));
  const thickest = Math.max(1, ...totals.from.values(), ...totals.to.values());
  const increment = Math.min(24, 54 / thickest);
  const offsets: Record<Role, Map<NodeId, number>> = { from: new Map(), to: new Map() };

  function place(role: Role, node: NodeId, width: number) {
    const y = offsets[role].get(node) ?? positions.get(node)! - (totals[role].get(node) ?? 0) * increment / 2;
    offsets[role].set(node, y + width);
    return y;
  }

  const ribbons = directions.map((direction, index) => {
    const width = direction.records.length * increment;
    const start = place('from', direction.from.id, width);
    const end = place('to', direction.to.id, width);
    const x = (index + 1) / (directions.length + 1);
    const ease = x * x * (3 - 2 * x);
    const center = start + (end - start) * ease + width / 2;
    const path = [
      'M 0', start, 'C 32', start, '68', end, '100', end,
      'L 100', end + width, 'C 68', end + width, '32', start + width, '0', start + width, 'Z',
    ].join(' ');
    return { direction, x, center, path };
  });
  return { nodes, positions, totals, ribbons };
}

function HandoffPlot({ directions, total, onOpen }: {
  directions: HandoffDirection[]; total: number;
  onOpen(selection: MetricSelection<HandoffDirection>): void;
}) {
  const [focused, setFocused] = useState<Highlight | null>(null);
  const [hovered, setHovered] = useState<Highlight | null>(null);
  const ribbonButtons = useRef(new Map<string, HTMLButtonElement>());
  const { nodes, positions, totals, ribbons } = plotHandoffs(directions);
  const highlight = hovered ?? focused;
  const currentDirection = highlight?.role === 'direction' ? directions.find(direction => direction.id === highlight.id) : undefined;
  const currentNode = nodes.find(node => node.id === highlight?.id && highlight.role !== 'direction');
  const relatedCount = highlight?.role === 'direction' ? currentDirection?.records.length
    : highlight ? totals[highlight.role].get(highlight.id) : undefined;
  const readout = currentDirection ? directionName(currentDirection)
    : currentNode && highlight && highlight.role !== 'direction' ? nodeName(currentNode) + ' · ' + roleLabel[highlight.role]
    : '交接共';

  function focusRibbon(role: Role, node: HandoffNode, last = false) {
    const associated = directions.filter(direction => direction[role].id === node.id);
    const direction = last ? associated.at(-1) : associated[0];
    if (direction) {
      setHovered(null);
      ribbonButtons.current.get(direction.id)?.focus();
    }
  }

  function nodeKey(event: KeyboardEvent<HTMLButtonElement>, role: Role, node: HandoffNode) {
    const keys = ['ArrowUp', 'ArrowDown', role === 'from' ? 'ArrowRight' : 'ArrowLeft'];
    if (!keys.includes(event.key)) return;
    event.preventDefault();
    focusRibbon(role, node, event.key === 'ArrowUp');
  }

  function ribbonKey(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const next = directions[index + (event.key === 'ArrowDown' ? 1 : -1)];
    if (next) {
      setHovered(null);
      ribbonButtons.current.get(next.id)?.focus();
    }
  }

  function endpoints(role: Role) {
    return <div className="review-flow-endpoints" data-role={role}>
      <span className="review-flow-role">{roleLabel[role]}</span>
      {nodes.map(node => {
        const count = totals[role].get(node.id);
        if (!count) return null;
        return <button key={node.id} type="button" className="review-flow-endpoint" data-node={node.id}
          style={{ top: positions.get(node.id) }}
          aria-label={node.name + '，' + roleLabel[role] + '，' + count + ' 次' + (node.archived ? '，已归档' : '')}
          onFocus={() => setFocused({ role, id: node.id })}
          onBlur={() => setFocused(null)}
          onPointerEnter={() => setHovered({ role, id: node.id })}
          onPointerLeave={() => setHovered(null)}
          onKeyDown={event => nodeKey(event, role, node)} onClick={() => focusRibbon(role, node)}
        >
          <strong>{node.name}</strong>
          <small>{count} 次{node.archived && ' · 已归档'}</small>
        </button>;
      })}
    </div>;
  }

  return <>
    <div className="review-flow-handoff-plot" role="group" aria-label="交接流向图">
      {endpoints('from')}
      <div className="review-flow-ribbons">
        <svg aria-hidden="true" viewBox={'0 0 100 ' + plotHeight} preserveAspectRatio="none">
          {ribbons.map(({ direction, path }) => <path key={direction.id} data-node={direction.from.id}
            data-dim={!!highlight && !connected(direction, highlight)} data-highlight={!!highlight && connected(direction, highlight)}
            d={path} onPointerEnter={() => setHovered({ role: 'direction', id: direction.id })}
            onPointerLeave={() => setHovered(null)} onClick={() => {
              const trigger = ribbonButtons.current.get(direction.id);
              if (trigger) onOpen({ item: direction, trigger });
            }} />)}
        </svg>
        {ribbons.map(({ direction, x, center }, index) => <button key={direction.id} type="button"
          className="review-flow-ribbon-button" data-node={direction.from.id}
          ref={button => { if (button) ribbonButtons.current.set(direction.id, button); else ribbonButtons.current.delete(direction.id); }}
          style={{ '--flow-ribbon-x': (x * 100) + '%', '--flow-ribbon-y': center + 'px' } as CSSProperties}
          aria-label={direction.from.name + '到' + direction.to.name + '，' + direction.records.length + ' 次'}
          aria-haspopup="dialog"
          onFocus={() => setFocused({ role: 'direction', id: direction.id })}
          onBlur={() => setFocused(null)}
          onPointerEnter={() => setHovered({ role: 'direction', id: direction.id })}
          onPointerLeave={() => setHovered(null)}
          onKeyDown={event => ribbonKey(event, index)}
          onClick={event => onOpen({ item: direction, trigger: event.currentTarget })}
        >{direction.records.length} 次</button>)}
      </div>
      {endpoints('to')}
    </div>
    <p className="review-flow-handoff-readout" aria-live="polite">
      {readout}
      {' '}{relatedCount ?? total} 次
      {relatedCount !== undefined && ' · 占本范围 ' + ratioLabel(percentage(relatedCount, total)) + '（' + relatedCount + ' / ' + total + '）'}
    </p>
  </>;
}

function HandoffHistory({ item, total }: { item: HandoffDirection; total: number }) {
  const [record, setRecord] = useState<HandoffRecord | null>(null);
  const originalHeading = useRef<HTMLHeadingElement>(null);
  const recordButtons = useRef(new Map<string, HTMLButtonElement>());
  const returningTo = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (record) originalHeading.current?.focus();
    else if (returningTo.current) {
      recordButtons.current.get(returningTo.current)?.focus();
      returningTo.current = null;
    }
  }, [record]);

  if (record) return <div className="review-flow-original">
    <button className="review-button" type="button" onClick={() => {
      returningTo.current = record.id;
      setRecord(null);
    }}>返回交接记录</button>
    <h3 ref={originalHeading} tabIndex={-1}><code>{record.id}</code> · 固定历史记录</h3>
    <p className="review-flow-detail-scope">{nodeName(item.from)} → {nodeName(item.to)}</p>
    <p className="review-flow-detail-scope"><time dateTime={record.timestamp}>{recordTime(record.timestamp)}</time> · {flowTimeZone}</p>
    <p>{record.summary}</p>
  </div>;

  return <>
    <p className="review-flow-detail-scope">{nodeName(item.from)} → {nodeName(item.to)}</p>
    <p className="review-flow-detail-summary">
      <strong>{item.records.length} 次</strong> · 占本范围 {ratioLabel(percentage(item.records.length, total))}（{item.records.length} / {total}）
    </p>
    <ol className="review-flow-records">
      {item.records.map(record => <li key={record.id}>
        <strong><code>{record.id}</code></strong>
        <p><time dateTime={record.timestamp}>{recordTime(record.timestamp)}</time> <span>{flowTimeZone}</span></p>
        <button className="review-flow-table-link" type="button" aria-label={'查看 ' + record.id + ' 原记录'}
          ref={button => { if (button) recordButtons.current.set(record.id, button); else recordButtons.current.delete(record.id); }}
          onClick={() => setRecord(record)}>查看原记录</button>
      </li>)}
    </ol>
  </>;
}

export function FlowHandoffCase({ reducedMotion }: { reducedMotion: boolean }) {
  const [scopeId, setScopeId] = useState<(typeof handoffScopes)[number]['id']>('week');
  const [showTable, setShowTable] = useState(false);
  const [selection, setSelection] = useState<MetricSelection<HandoffDirection> | null>(null);
  const scope = handoffScopes.find(option => option.id === scopeId) ?? handoffScopes[0];
  const { directions, total } = handoffMetrics(scope);
  const isolated = handoffNodes.filter(node => !directions.some(direction => direction.from.id === node.id || direction.to.id === node.id));
  const tableOpen = showTable || !directions.length;
  const range = scope.start === scope.end ? scope.start : scope.start + ' 至 ' + scope.end;

  return <section className="review-flow-case review-flow-handoff" data-reduced-motion={reducedMotion}>
    <div className="review-flow-card">
      <header className="review-flow-header">
        <div className="review-flow-title">
          <h2>发布检查项目</h2>
          <p>项目会话历史</p>
        </div>
        <div className="review-flow-controls">
          <select aria-label="统计范围" className="review-button" value={scopeId} onChange={event => {
            const value = handoffScopes.find(option => option.id === event.currentTarget.value);
            if (value) setScopeId(value.id);
          }}>
            {handoffScopes.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
          </select>
        </div>
      </header>
      <MetricPlotChange revision={scope.id} duration={160} reducedMotion={reducedMotion} crossfade={false}>
        {!tableOpen && <HandoffPlot key={scope.id} directions={directions} total={total} onOpen={setSelection} />}
        <div id="review-handoff-table" className="review-flow-table" data-open={tableOpen}>
          <p className="review-flow-handoff-readout">交接共 {total} 次</p>
          <table aria-label="交接方向">
            <thead><tr><th scope="col">发送方</th><th scope="col">接收方</th><th scope="col">交接</th><th scope="col">占全部</th></tr></thead>
            <tbody>
              {directions.map(direction => <tr key={direction.id}>
                <th scope="row"><button className="review-flow-table-link" type="button" aria-haspopup="dialog"
                  aria-label={'查看 ' + nodeName(direction.from) + ' 到 ' + nodeName(direction.to) + ' 的交接明细'}
                  onClick={event => setSelection({ item: direction, trigger: event.currentTarget })}
                >{direction.from.name}{direction.from.archived && <small>已归档</small>}</button></th>
                <td>{direction.to.name}{direction.to.archived && <small>已归档</small>}</td>
                <td>{direction.records.length} 次</td>
                <td>{ratioLabel(percentage(direction.records.length, total))}</td>
              </tr>)}
              {isolated.map(node => <tr key={node.id}>
                <th scope="row">{nodeName(node)}</th><td>无交接</td><td>0 次</td><td>{ratioLabel(percentage(0, total))}</td>
              </tr>)}
            </tbody>
          </table>
        </div>
      </MetricPlotChange>
      <footer className="review-flow-foot">
        <div>
          <p>{range} · UTC+08:00</p>
          {!tableOpen && isolated.length > 0 && <p className="review-flow-graph-only">
            {isolated.map(node => node.name + ' 0 次').join('，')}
          </p>}
        </div>
        {directions.length > 0 && <button className="review-button review-flow-view-control" type="button"
          aria-controls="review-handoff-table" aria-expanded={showTable}
          onClick={() => setShowTable(!showTable)}>{showTable ? '流向图' : '按方向查看'}</button>}
      </footer>
    </div>
    {selection && <MatrixDetail title={directionName(selection.item) + ' · 交接记录'} trigger={selection.trigger} onClose={() => setSelection(null)}>
      <HandoffHistory item={selection.item} total={total} />
    </MatrixDetail>}
  </section>;
}
