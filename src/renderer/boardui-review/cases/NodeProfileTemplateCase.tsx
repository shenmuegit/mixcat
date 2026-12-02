import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Dialog } from '../../Dialog';
import { Icon } from '../../Icon';
import { NodeAvatar } from '../../NodeAvatar';

const node = {
  id: 'N-127-027',
  name: '跨季度发布资料一致性复核与可追溯审阅节点',
  project: '发布验收项目',
  model: 'Sol',
  role: null,
};
const days = [
  { date: '2026-12-01', label: '12 月 1 日' },
  { date: '2026-12-02', label: '12 月 2 日' },
  { date: '2026-12-03', label: '12 月 3 日' },
] as const;
type Day = typeof days[number]['date'];
type Run = { id: string; date: Day; label: string; outcome: '已完成' | '失败'; reason: string };
const currentRun: Run = {
  id: 'RUN-127-028', date: '2026-12-02', label: '发布记录核对完成', outcome: '已完成',
  reason: '发布清单、运行回执及引用编号均与当前版本一致。',
};
const previousRun: Run = {
  id: 'RUN-127-021', date: '2026-12-01', label: '发布来源核对失败', outcome: '失败',
  reason: '当日的发布清单缺少运行回执编号，来源未能完成核对。',
};
type HistoryEvent = { id: string; run: Run; title: string; time: string; status: '已记录' | '待核对' | '失败' | '已完成' };
const events: HistoryEvent[] = [
  { id: 'EVT-127-021-1', run: previousRun, title: '读取发布日期', time: '09:10', status: '已记录' },
  { id: 'EVT-127-021-2', run: previousRun, title: '核对项目版本', time: '09:12', status: '已记录' },
  { id: 'EVT-127-021-3', run: previousRun, title: '读取发布清单', time: '09:14', status: '已记录' },
  { id: 'EVT-127-021-4', run: previousRun, title: '比对材料路径', time: '09:17', status: '已记录' },
  { id: 'EVT-127-021-5', run: previousRun, title: '确认成果归属', time: '09:19', status: '已记录' },
  { id: 'EVT-127-021-6', run: previousRun, title: '匹配引用编号', time: '09:20', status: '待核对' },
  { id: 'EVT-127-021-7', run: previousRun, title: '查询运行回执', time: '09:23', status: '待核对' },
  { id: 'EVT-127-021-8', run: previousRun, title: '记录缺少回执编号', time: '09:25', status: '失败' },
  { id: 'EVT-127-028-1', run: currentRun, title: '读取发布日期', time: '10:18', status: '已记录' },
  { id: 'EVT-127-028-2', run: currentRun, title: '核对项目版本', time: '10:20', status: '已记录' },
  { id: 'EVT-127-028-3', run: currentRun, title: '比对修订后的清单', time: '10:23', status: '已记录' },
  { id: 'EVT-127-028-4', run: currentRun, title: '确认成果归属', time: '10:27', status: '已记录' },
  { id: 'EVT-127-028-5', run: currentRun, title: '核对关联的运行回执', time: '10:31', status: '已记录' },
  { id: 'EVT-127-028-6', run: currentRun, title: '匹配文档引用编号', time: '10:34', status: '已记录' },
  { id: 'EVT-127-028-7', run: currentRun, title: '汇总发布材料来源', time: '10:39', status: '已记录' },
  { id: 'EVT-127-028-8', run: currentRun, title: '确认当前发布记录', time: '10:42', status: '已完成' },
];
const currentSource = events.find(item => item.run.id === currentRun.id && item.status === '已完成')!;
type Detail = { kind: 'config' } | { kind: 'run'; run: Run } | { kind: 'event'; event: HistoryEvent };
type ReadingPosition = { date: Day; scroll: number; mainScroll: number; trigger: HTMLButtonElement };

export function NodeProfileTemplateCase() {
  const [date, setDate] = useState<Day>(currentRun.date);
  const [cursor, setCursor] = useState<Day>(currentRun.date);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [origin, setOrigin] = useState<ReadingPosition | null>(null);
  const history = useRef<HTMLDivElement>(null);
  const navigation = useRef<'locate' | ReadingPosition | null>(null);
  const detailTrigger = useRef<HTMLButtonElement>(null);
  const results = events.filter(event => event.run.date === date);

  useLayoutEffect(() => {
    const intent = navigation.current;
    navigation.current = null;
    const viewport = history.current;
    if (!viewport || !intent) return;
    if (intent === 'locate') {
      const target = viewport.querySelector<HTMLButtonElement>(`[data-event-id="${currentSource.id}"]`);
      target?.scrollIntoView({ block: 'nearest' });
      target?.focus({ preventScroll: true });
    } else {
      viewport.scrollTop = intent.scroll;
      const main = viewport.closest('main');
      if (main) main.scrollTop = intent.mainScroll;
      intent.trigger.focus({ preventScroll: true });
    }
  }, [date, origin]);

  function locate(trigger: HTMLButtonElement) {
    const viewport = history.current;
    navigation.current = 'locate';
    setOrigin({ date, scroll: viewport?.scrollTop ?? 0, mainScroll: viewport?.closest('main')?.scrollTop ?? 0, trigger });
    setDate(currentSource.run.date);
    setCursor(currentSource.run.date);
  }

  function returnToReading() {
    if (!origin) return;
    navigation.current = origin;
    setDate(origin.date);
    setCursor(origin.date);
    setOrigin(null);
  }

  function changeDate(next: Day) {
    setCursor(next);
    setDate(next);
    if (history.current) history.current.scrollTop = 0;
  }

  function navigateDates(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const destinations: Record<string, number | undefined> = {
      ArrowUp: Math.max(0, index - 1),
      ArrowLeft: Math.max(0, index - 1),
      ArrowDown: Math.min(days.length - 1, index + 1),
      ArrowRight: Math.min(days.length - 1, index + 1),
      Home: 0,
      End: days.length - 1,
    };
    const next = destinations[event.key];
    if (next === undefined) return;
    event.preventDefault();
    setCursor(days[next].date);
    event.currentTarget.closest('ul')?.querySelectorAll('button')[next]?.focus();
  }

  function showDetail(value: Detail, trigger: HTMLButtonElement) {
    detailTrigger.current = trigger;
    setDetail(value);
  }

  function closeDetail() {
    setDetail(null);
    const trigger = detailTrigger.current;
    requestAnimationFrame(() => trigger?.focus({ preventScroll: true }));
  }

  return <article className="review-node-profile">
    <div className="profile-summary">
      <section className="profile-identity" aria-label="节点身份">
        <div className="profile-name"><NodeAvatar name={node.name} nodeId={node.id} detail /><h2>{node.name}</h2></div>
        <dl>
          <dt>节点 ID</dt><dd><code>{node.id}</code></dd>
          <dt>项目</dt><dd>{node.project}</dd>
          <dt>角色</dt><dd>{node.role ?? '未提供'}</dd>
        </dl>
        <button type="button" className="review-button" onClick={event => showDetail({ kind: 'config' }, event.currentTarget)}>查看配置</button>
      </section>
      <section className="profile-current" aria-label="当前结果">
        <header>
          <h2>当前结果</h2><span className="profile-outcome"><Icon name="check" size={14} />{currentRun.outcome}</span>
        </header>
        <p><strong>{currentRun.label}</strong></p>
        <p>{currentRun.reason}</p>
        <dl>
          <dt>来源</dt><dd><code>{currentRun.id}</code></dd>
          <dt>记录</dt><dd><time dateTime={`${currentRun.date}T${currentSource.time}:00+08:00`}>12 月 2 日 {currentSource.time} · UTC+08:00</time></dd>
        </dl>
        <div className="profile-actions">
          <button type="button" className="review-button"
            onClick={event => showDetail({ kind: 'run', run: currentRun }, event.currentTarget)}>查看运行</button>
          <button type="button" className="review-button" disabled={!!origin}
            onClick={event => locate(event.currentTarget)}>定位历史记录</button>
        </div>
      </section>
    </div>
    <div className="profile-history-layout">
      <section className="profile-dates" aria-label="事件视图">
        <h2>事件日期</h2>
        <ul>{days.map((day, index) => <li key={day.date}>
          <button type="button" className="review-button" aria-pressed={date === day.date}
            tabIndex={cursor === day.date ? 0 : -1} onKeyDown={event => navigateDates(event, index)}
            onClick={() => changeDate(day.date)}>
            <time dateTime={day.date}>{day.label}</time>
            <span>{events.filter(item => item.run.date === day.date).length} 条</span>
          </button>
        </li>)}</ul>
      </section>
      <section className="profile-history" aria-label="会话历史">
        <header>
          <div><h2>会话历史</h2><p>{date} · UTC+08:00</p></div>
          {origin && <button type="button" className="review-button" onClick={returnToReading}>返回原位置</button>}
        </header>
        <div className="profile-history-viewport" ref={history} role="region" aria-label="历史记录列表" tabIndex={0}>
          {results.length ? <ul key={date} className="profile-history-list">{results.map(item =>
            <li key={item.id}><button type="button" data-event-id={item.id} data-status={item.status}
              aria-current={origin && item.id === currentSource.id ? 'location' : undefined}
              onClick={event => showDetail({ kind: 'event', event: item }, event.currentTarget)}>
              <time dateTime={`${date}T${item.time}:00+08:00`}>{item.time}</time>
              <span>{item.title}</span><span className="profile-history-state">{item.status}</span>
            </button></li>,
          )}</ul> : <p className="profile-history-empty" role="status">所选日期 {date} 内暂无此节点的历史记录。</p>}
        </div>
      </section>
    </div>
    {detail && <Dialog className="roster-template-dialog" title={detail.kind === 'config' ? '节点配置' : detail.kind === 'run' ? '运行记录' : '历史记录'}
      onClose={closeDetail}>
      <div className="roster-dialog-identity">
        <NodeAvatar name={node.name} nodeId={node.id} detail />
        <div><strong>{node.name}</strong><code>{node.id}</code></div>
      </div>
      {detail.kind === 'config' ? <dl>
        <dt>项目</dt><dd>{node.project}</dd><dt>角色</dt><dd>{node.role ?? '未提供'}</dd>
        <dt>模型</dt><dd>{node.model}</dd>
      </dl> : detail.kind === 'run' ? <>
        <p>{detail.run.label}</p><p>{detail.run.reason}</p>
        <dl><dt>运行 ID</dt><dd><code>{detail.run.id}</code></dd><dt>日期</dt><dd>{detail.run.date}</dd>
          <dt>状态</dt><dd>{detail.run.outcome}</dd></dl>
      </> : <>
        <p>{detail.event.title}</p>
        <dl><dt>记录 ID</dt><dd><code>{detail.event.id}</code></dd>
          <dt>运行 ID</dt><dd><code>{detail.event.run.id}</code></dd>
          <dt>时间</dt><dd>{detail.event.run.date} {detail.event.time} · UTC+08:00</dd>
          <dt>状态</dt><dd>{detail.event.status}</dd></dl>
        {detail.event.status === '失败' && <p className="profile-failure">{detail.event.run.reason}</p>}
      </>}
      <button type="button" className="review-button" onClick={closeDetail}>返回</button>
    </Dialog>}
  </article>;
}
