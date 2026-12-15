import { useEffect, useRef, useState, type DragEvent, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import type { PersonalTodo } from '../shared/personal-todos';
import type { AppCommand } from '../shared/types';
import { byDate, categories, groupTodos, localDay, matchesFilter, monthDays, newTodo, priorities, shiftMonth, statuses } from './personal-todo-list';
import { commandMessage, type Execute } from './execute-command';
import { Dialog } from './Dialog';
import { Icon } from './Icon';
import { PixelIcon } from './PixelIcon';
import { SearchField } from './SearchField';

type Props = { active: boolean; sidebar: HTMLElement | null; execute: Execute; onSelect?: () => void };
type Field = 'title' | 'priority' | 'status' | 'category' | 'dueDate';
type Draft = { item: PersonalTodo; focus: Field; creating: boolean };
type Notice = { message: string; undo?: PersonalTodo };
const views = ['清单', '看板', '日历'] as const;
const scopes = ['全部待办', '今日到期', '已逾期', '已完成'] as const;
const statusKeys = Object.keys(statuses) as PersonalTodo['status'][];

function useToday(active: boolean) {
  const [today, setToday] = useState(() => localDay(new Date()));
  useEffect(() => {
    if (!active) return;
    let timer: number;
    function refresh() {
      const now = new Date();
      setToday(localDay(now));
      const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
      clearTimeout(timer);
      timer = window.setTimeout(refresh, next.getTime() - now.getTime());
    }
    refresh();
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [active]);
  return today;
}

function shortDate(date: string) {
  const [year, month, day] = date.split('-');
  return (year === String(new Date().getFullYear()) ? '' : year + '年') + Number(month) + '月' + Number(day) + '日';
}

function DateLabel({ item, today }: { item: PersonalTodo; today: string }) {
  const date = item.dueDate;
  if (!date) return <span className="todo-muted">无日期</span>;
  const days = (Date.parse(date) - Date.parse(today)) / 86_400_000;
  const overdue = item.status !== 'done' && days < 0;
  const text = overdue ? `逾期 ${-days} 天` : days === 0 ? '今天' : days === 1 ? '明天' : shortDate(date);
  return <time dateTime={date} title={date} className={overdue ? 'todo-late' : days === 0 ? 'todo-due' : ''}>
    <TodoIcon name="日历" />{text}
  </time>;
}

function TodoIcon({ name }: { name: string }) {
  const paths: Record<string, string> = {
    全部待办: 'M8 6h13M8 12h13M8 18h13M3 6h1m-1 6h1m-1 6h1',
    日历: 'M3 5h18v16H3zM3 10h18M7 3v4m10-4v4M8 14h2m4 0h2',
    已逾期: 'M21 12a9 9 0 1 1-9-9 9 9 0 0 1 9 9M12 7v5l3 2',
    已完成: 'M21 12a9 9 0 1 1-9-9 9 9 0 0 1 9 9M8 12l3 3 5-6',
    回车: 'M20 5v10H4m5 5-5-5 5-5',
    看板: 'M3 4h7v16H3zm11 0h7v11h-7z',
  };
  return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={paths[name]} />
  </svg>;
}

function Category({ value }: { value: PersonalTodo['category'] }) {
  return value ? <span className="todo-category" data-category={value}>{value}</span> : <>—</>;
}

function Priority({ value }: { value: PersonalTodo['priority'] }) {
  return value ? <span className="todo-priority" data-priority={value}><PixelIcon name="flag" />{value}</span> : <>—</>;
}

function Status({ value }: { value: PersonalTodo['status'] }) {
  return <span className="todo-state" data-state={value}>{statuses[value]}</span>;
}

function TodoDialog({ draft, pending, error, close, save, remove }: {
  draft: Draft; pending: boolean; error: string; close(): void;
  save(item: PersonalTodo): void; remove(): void;
}) {
  const [item, setItem] = useState(draft.item);
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    const field = form.current?.elements.namedItem(draft.focus);
    if (field instanceof HTMLElement) field.focus();
  }, [draft.focus]);
  return <Dialog className="todo-dialog" title={draft.creating ? '新建待办' : '编辑待办'} onClose={close} closeDisabled={pending}>
    <form ref={form} className="form-stack" onSubmit={event => {
      event.preventDefault();
      if (!pending && item.title.trim()) save({ ...item, title: item.title.trim() });
    }}>
      <label>待办事项<input name="title" value={item.title} required disabled={pending} autoComplete="off"
        onChange={e => setItem({ ...item, title: e.target.value })} /></label>
      <label>截止日期<input name="dueDate" type="date" value={item.dueDate ?? ''} disabled={pending}
        onChange={e => setItem({ ...item, dueDate: e.target.value || null })} /></label>
      <div className="todo-options">
        <label>优先级<select name="priority" disabled={pending} value={item.priority ?? ''}
          onChange={e => setItem({ ...item, priority: e.target.value as PersonalTodo['priority'] || null })}>
          <option value="">未设置</option>{priorities.map(p => <option key={p}>{p}</option>)}
        </select></label>
        <label>分类<select name="category" disabled={pending} value={item.category ?? ''}
          onChange={e => setItem({ ...item, category: e.target.value as PersonalTodo['category'] || null })}>
          <option value="">未分类</option>{categories.map(c => <option key={c}>{c}</option>)}
        </select></label>
      </div>
      <label>进行状态<select name="status" disabled={pending} value={item.status}
        onChange={e => setItem({ ...item, status: e.target.value as PersonalTodo['status'] })}>
        {statusKeys.map(s => <option key={s} value={s}>{statuses[s]}</option>)}
      </select></label>
      {error && <div className="inline-error" role="alert">{error}</div>}
      <div className="modal-actions">
        {!draft.creating && <button type="button" className="button secondary todo-delete" disabled={pending} onClick={remove}>删除</button>}
        <button type="button" className="button secondary" disabled={pending} onClick={close}>取消</button>
        <button type="submit" className="button primary" disabled={pending || !item.title.trim()}>保存</button>
      </div>
    </form>
  </Dialog>;
}

export function PersonalTodos({ active, sidebar, execute, onSelect }: Props) {
  const today = useToday(active);
  const [items, setItems] = useState<PersonalTodo[] | null>(null);
  const [filter, setFilter] = useState<string>('全部待办');
  const [view, setView] = useState<typeof views[number]>('清单');
  const [byStatus, setByStatus] = useState(false);
  const [month, setMonth] = useState<string | null>(null);
  const dragging = useRef<string | null>(null);
  const [query, setQuery] = useState('');
  const [text, setText] = useState('');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [collapsed, setCollapsed] = useState<string[]>([]);
  const inFlight = useRef(false);
  const quick = useRef<HTMLInputElement>(null);
  const retryItem = useRef<PersonalTodo | null>(null);
  const search = useRef<HTMLInputElement>(null);
  const executor = useRef(execute);
  executor.current = execute;

  async function run(command: Extract<AppCommand, { type: 'get_personal_todos' | 'save_personal_todo' | 'delete_personal_todo' }>) {
    if (inFlight.current) return false;
    inFlight.current = true;
    setPending(true);
    setError('');
    try {
      const reply = await executor.current(command, undefined, { handleFailure: 'caller' });
      if (!reply?.personalTodos) throw Error('未收到待办清单，请重试。');
      setItems(reply.personalTodos);
      // A later operation may acknowledge an earlier save whose reply was lost.
      const submitted = retryItem.current;
      if (submitted && reply.personalTodos.some(item => item.id === submitted.id)) {
        retryItem.current = null;
        setText('');
      }
      return true;
    } catch (e) {
      setError(commandMessage(e));
      return false;
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  useEffect(() => {
    if (active && items === null) void run({ type: 'get_personal_todos' });
  }, [active, items]);
  useEffect(() => {
    if (!notice || pending || error || !active || draft) return;
    const timer = window.setTimeout(() => setNotice(null), notice.undo ? 6500 : 2200);
    return () => clearTimeout(timer);
  }, [notice, pending, error, active, draft]);

  if (!active) return null;
  if (!items) return <div className="loading-state">{error ? <>
    <p role="alert">{error}</p><button className="button secondary" onClick={() => void run({ type: 'get_personal_todos' })}>重试</button>
  </> : '正在读取待办…'}</div>;

  const keyword = query.trim().toLowerCase();
  const matching = items.filter(t => t.title.toLowerCase().includes(keyword));
  if (view !== '清单' || filter === '已完成') matching.sort(byDate);
  const visible = matching.filter(t => matchesFilter(t, filter, today));
  const cards = byStatus && filter === '全部待办' ? matching : visible;
  const groups = filter === '已完成' ? new Map([['已完成', visible]]) : groupTodos(visible, today);
  const heading = /^\d{4}-/.test(filter) ? shortDate(filter) : filter;
  const currentMonth = month ?? today;
  const monthKey = currentMonth.slice(0, 7);
  const days = monthDays(currentMonth);
  const dated = new Map<string, PersonalTodo[]>();
  const marked = new Set<string>();
  for (const item of items) {
    if (item.dueDate && item.status !== 'done') marked.add(item.dueDate);
  }
  for (const item of visible) {
    if (!item.dueDate) continue;
    const day = dated.get(item.dueDate);
    if (day) day.push(item);
    else dated.set(item.dueDate, [item]);
  }
  const count = view === '日历' ? days.reduce((total, date) => total + (dated.get(date)?.length ?? 0), 0)
    : view === '看板' ? cards.length : visible.length;

  function select(value: string) {
    setFilter(value);
    if (value === '今日到期') setMonth(null);
    else if (/^\d{4}-/.test(value)) setMonth(value);
    setView('清单');
    onSelect?.();
  }
  function create(defaults: Partial<PersonalTodo> = {}) {
    setError('');
    setDraft({ item: { ...newTodo(filter, today), id: crypto.randomUUID(), ...defaults }, creating: true, focus: 'title' });
  }
  function edit(item: PersonalTodo, focus: Field = 'title') {
    setError('');
    setDraft({ item, creating: false, focus });
  }
  async function save(item: PersonalTodo, undo?: PersonalTodo, adding = false) {
    if (!await run({ type: 'save_personal_todo', item })) return;
    setDraft(null);
    if (adding) {
      if (!matchesFilter(item, filter, today)) setFilter(item.status === 'done' ? '已完成' : '全部待办');
      setQuery('');
      setCollapsed([]);
    }
    setNotice({ message: adding ? '已添加待办' : item.status === 'done' ? '已完成待办' : '已保存', undo });
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!text.trim() || inFlight.current) return;
    retryItem.current ??= { ...newTodo(filter, today), title: text.trim(), id: crypto.randomUUID() };
    await save(retryItem.current, undefined, true);
    requestAnimationFrame(() => quick.current?.focus());
  }
  async function remove(item: PersonalTodo) {
    if (!await run({ type: 'delete_personal_todo', id: item.id })) return;
    setDraft(null);
    setNotice({ message: '已删除待办', undo: item });
  }
  function toggle(item: PersonalTodo) {
    void save({ ...item, status: item.status === 'done' ? 'todo' : 'done' }, item);
  }
  function checkbox(item: PersonalTodo) {
    return <input className="todo-check" type="checkbox" checked={item.status === 'done'} disabled={pending}
      aria-label={`${item.status === 'done' ? '恢复' : '完成'} ${item.title}`} onChange={() => toggle(item)} />;
  }
  function title(item: PersonalTodo) {
    return <button className="todo-title" type="button" disabled={pending} onClick={() => edit(item)}>{item.title}</button>;
  }
  function filterButton(value: string) {
    const category = categories.find(c => c === value);
    return <li key={value}><button type="button" aria-label={value} aria-current={filter === value ? 'page' : undefined}
      onClick={() => select(value)}>
      {category ? <Category value={category} /> : <><TodoIcon name={value === '今日到期' ? '日历' : value} />{value}</>}
      <small>{items!.filter(t => matchesFilter(t, value, today)).length}</small>
    </button></li>;
  }
  function draggable(item: PersonalTodo) {
    return {
      draggable: !pending,
      onDragStart(event: DragEvent) {
        dragging.current = item.id;
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('application/x-mixcat-todo', item.id);
      },
      onDragEnd() { dragging.current = null; },
    };
  }
  function dropTarget(change: Pick<PersonalTodo, 'priority'> | Pick<PersonalTodo, 'status'> | Pick<PersonalTodo, 'dueDate'>) {
    return {
      onDragOver(event: DragEvent) {
        if (!dragging.current || pending) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        event.currentTarget.classList.add('todo-drop');
      },
      onDragLeave(event: DragEvent) {
        if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) {
          event.currentTarget.classList.remove('todo-drop');
        }
      },
      onDrop(event: DragEvent) {
        event.preventDefault();
        event.currentTarget.classList.remove('todo-drop');
        const item = items!.find(row => row.id === dragging.current);
        dragging.current = null;
        if (!item || pending) return;
        if ('priority' in change ? item.priority === change.priority
          : 'status' in change ? item.status === change.status : item.dueDate === change.dueDate) return;
        void save({ ...item, ...change }, item);
      },
    };
  }
  function calendar(mini: boolean) {
    return <section className={mini ? 'todo-mini' : 'todo-month'} aria-label={mini ? '按日期筛选' : '月历'}>
      <div className="todo-month-heading">
        <strong>{monthKey.slice(0, 4)}年{Number(monthKey.slice(5))}月</strong>
        <button aria-label="上个月" onClick={() => setMonth(shiftMonth(currentMonth, -1))}><Icon name="back" size={16} /></button>
        {!mini && <button onClick={() => setMonth(null)}>本月</button>}
        <button aria-label="下个月" onClick={() => setMonth(shiftMonth(currentMonth, 1))}><Icon name="arrow" size={16} /></button>
      </div>
      <div className="todo-week">{[...'一二三四五六日'].map(label => <span key={label}>{label}</span>)}</div>
      <div className="todo-days">
        {days.map(date => {
          const number = Number(date.slice(-2));
          const other = !date.startsWith(monthKey);
          const records = dated.get(date);
          if (mini) return <button key={date} data-date={date} data-other={other} data-marked={marked.has(date)}
            aria-label={date} aria-current={date === today ? 'date' : undefined} aria-pressed={filter === date}
            onClick={() => select(date)}>{number}</button>;
          return <div key={date} className="todo-day" data-date={date} data-other={other}
            {...dropTarget({ dueDate: date })}>
            <button className="todo-date" disabled={pending} aria-label={date + ' 新建待办'}
              aria-current={date === today ? 'date' : undefined} onClick={() => create({ dueDate: date })}>
              <span>{number}</span>
            </button>
            {records?.map(item => <button key={item.id} className="todo-event" title={item.title} data-id={item.id}
              data-state={item.status} data-late={date < today} disabled={pending} {...draggable(item)}
              onClick={() => edit(item)}>{item.title}</button>)}
          </div>;
        })}
      </div>
    </section>;
  }
  function board() {
    const lanes = byStatus
      ? statusKeys.map(status => ({ key: status, label: <Status value={status} />, change: { status },
        records: cards.filter(t => t.status === status) }))
      : [...priorities, null].map(priority => ({ key: priority ?? 'none', label: priority ? <Priority value={priority} /> : '未设置',
        change: { priority }, records: cards.filter(t => t.priority === priority) }));
    return <>
      <div className="todo-board-controls" role="group" aria-label="看板分列">
        <button aria-pressed={!byStatus} onClick={() => setByStatus(false)}>优先级</button>
        <button aria-pressed={byStatus} onClick={() => setByStatus(true)}>进行状态</button>
      </div>
      <div className="todo-board">
        {lanes.map(({ key, label, change, records }) =>
          <section className="todo-lane" key={key} data-lane={key} {...dropTarget(change)}>
            <div className="todo-lane-heading">
              {label}<small>{records.length}</small>
              <button className="todo-add" aria-label={`在${byStatus ? statuses[key as PersonalTodo['status']] : key === 'none' ? '未设置' : key}列添加待办`}
                disabled={pending} onClick={() => create(change)}><Icon name="plus" size={16} /></button>
            </div>
            {records.map(item =>
              <article key={item.id} className="todo-ticket" data-id={item.id} {...draggable(item)}>
                <div className="todo-label">{checkbox(item)}{title(item)}</div>
                <footer>
                  {byStatus ? <Priority value={item.priority} /> : <Status value={item.status} />}
                  {item.dueDate && <DateLabel item={item} today={today} />}
                </footer>
              </article>)}
            {!records.length && <p className="todo-empty">拖到这里</p>}
          </section>)}
      </div>
    </>;
  }
  return <>
    {sidebar && createPortal(<div className="todo-sidebar">
      <header className="todo-sidebar-heading"><h2>个人待办</h2></header>
      <ul className="workspace-list">{scopes.map(filterButton)}</ul>
      <h3>分类</h3>
      <ul className="workspace-list">{categories.map(filterButton)}</ul>
      {calendar(true)}
    </div>, sidebar)}
    <main className="personal-todos">
      <div className="todo-page">
        <div className="todo-heading">
          <h1>{heading}</h1>
          <time dateTime={today}>{shortDate(today)} · {new Date(today + 'T12:00:00').toLocaleDateString('zh-CN', { weekday: 'long' })}</time>
          <SearchField inputRef={search} label="搜索待办" clearLabel="清空待办搜索" placeholder="搜索待办"
            className="todo-search" value={query} onChange={setQuery} />
          <button className="button primary" disabled={pending} onClick={() => create()}><Icon name="plus" size={16} />新建待办</button>
        </div>
        <div className="todo-tabs">
          {views.map(tab => <button key={tab} aria-pressed={view === tab} onClick={() => setView(tab)}>
            <TodoIcon name={tab === '清单' ? '全部待办' : tab} />{tab}
          </button>)}
          <small>{count} 项</small>
        </div>
        {error && !draft && <div className="inline-error" role="alert">{error}</div>}
        {view === '日历' ? calendar(false) : view === '看板' ? board() : <>
        {filter !== '已完成' && <form className="todo-quick" onSubmit={submit}>
          <Icon name="plus" size={18} />
          <input ref={quick} aria-label="添加待办" placeholder="添加待办，按回车保存" value={text}
            disabled={pending} onChange={e => {
              if (retryItem.current && e.target.value.trim() !== retryItem.current.title) retryItem.current = null;
              setText(e.target.value);
            }} />
          <button aria-label="快速添加" type="submit" disabled={pending || !text.trim()}><TodoIcon name="回车" /></button>
        </form>}
        {visible.length === 0 ? <p className="todo-empty">{query ? '没有匹配的待办' : filter === '已完成' ? '暂无已完成的事项' : '暂无待办'}</p> :
          Array.from(groups, ([group, rows]) => {
            const folded = collapsed.includes(group);
            return <section className="todo-group" key={group} aria-label={group}>
              <div className="todo-group-heading">
                <button className={group === '已逾期' ? 'todo-late' : ''} aria-expanded={!folded}
                  onClick={() => setCollapsed(folded ? collapsed.filter(g => g !== group) : [...collapsed, group])}>
                  <Icon name={folded ? 'chevron' : 'chevronDown'} size={15} />{group}
                </button>
                <small>{rows.length}</small>
                {group !== '已完成' && <button aria-label={group + '添加待办'} className="todo-add"
                  onClick={() => create(group === '今日到期' ? { dueDate: today } : {})} disabled={pending}><Icon name="plus" size={17} /></button>}
              </div>
              {!folded && rows.map(item => <div key={item.id} className="todo-row" data-id={item.id}>
                <div className="todo-label">{checkbox(item)}{title(item)}</div>
                <button aria-label="编辑分类" onClick={() => edit(item, 'category')} disabled={pending}><Category value={item.category} /></button>
                <button aria-label="编辑优先级" onClick={() => edit(item, 'priority')} disabled={pending}><Priority value={item.priority} /></button>
                <button aria-label="编辑状态" onClick={() => edit(item, 'status')} disabled={pending}><Status value={item.status} /></button>
                <button aria-label="修改截止日期" onClick={() => edit(item, 'dueDate')} disabled={pending}><DateLabel item={item} today={today} /></button>
              </div>)}
            </section>;
          })}
        </>}
      </div>
      {notice && !draft && <div className="todo-notice" role="status">{notice.message}
        {notice.undo && <button disabled={pending} onClick={() => void save(notice.undo!)}>撤销</button>}
      </div>}
      {draft && <TodoDialog draft={draft} pending={pending} error={error} close={() => { setDraft(null); setError(''); }}
        save={item => void save(item, !draft.creating && draft.item.status !== 'done' && item.status === 'done' ? draft.item : undefined, draft.creating)}
        remove={() => void remove(draft.item)} />}
    </main>
  </>;
}
