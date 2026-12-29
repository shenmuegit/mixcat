import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { FeedCollectionDetail, FeedCommand, FeedConversationEntry, FeedEntry, FeedRun, FeedRunResult, FeedSchedule } from '../shared/feed';
import { agentDisplayName, type NativeAgentId } from '../shared/types';
import { orderedConversation } from '../shared/conversation-order';
import { ProjectMarkdown, ReferenceNavigation } from './ProjectMarkdown';
import { NativeRequestCard } from './NativeRequests';
import { feedErrorMessage, submitFeedOnEnter, useFeedForm, useFeedPage, type FeedFormMemory } from './FeedForms';
import type { FeedExecute } from './FeedWorkspace';
import { Icon } from './Icon';
import { FeedModelPicker } from './FeedModelPicker';
import { FeedNotion, type FeedNotionDirectory } from './FeedNotion';
import { ReadingFailure, ReadingPlaceholder, ReadingStatus, updateScrollEdge } from './ReadingFeedback';
export const feedRunLabel = (run: Pick<FeedRun, 'status'>) => ({ queued: '已排队', waiting_account: '等待连接', starting: '正在启动', running: '执行中', stopping: '正在停止', stopped: '已停止', completed: '执行完成', failed: '执行失败', needs_reconciliation: '执行结果未知，需核对', cancelled: '已撤回', steered: '已插队' }[run.status]);
export function feedTime(value?: string | null, timeZone?: string) { if (!value || !Number.isFinite(Date.parse(value))) return '时间未确认'; try { return new Date(value).toLocaleString('zh-CN', { hourCycle: 'h23', ...(timeZone ? { timeZone } : {}) }); } catch { return value; } }
export function scheduleLabel(schedule: FeedSchedule) { return schedule.frequency === 'manual' ? '尚未设置定时' : `${schedule.frequency === 'daily' ? '每日' : `每周${['日','一','二','三','四','五','六'][schedule.weekday]}`} ${schedule.time} · ${schedule.timeZone} · ${schedule.enabled ? '定时已启用' : '定时已暂停'}`; }
export function FeedResult({ entry, collectedAt }: { entry: FeedEntry; collectedAt: string }) {
  return <FeedResultContent title={entry.title} collectedAt={collectedAt}><ProjectMarkdown text={entry.body} /></FeedResultContent>;
}

function FeedResultContent({ title, collectedAt, children }: { title: string; collectedAt: string; children: ReactNode }) {
  return <article className="feed-result feed-results" aria-label="执行结果">
    <p className="feed-result-label">执行结果 · {feedTime(collectedAt)}</p>
    <h3>{title}</h3>
    <ReferenceNavigation.Provider value={null}>{children}</ReferenceNavigation.Provider>
  </article>;
}
type FeedPageState = Pick<ReturnType<typeof useFeedPage>, 'cursor' | 'loading' | 'more' | 'moreError'>;

function FeedPageControl({ page, label, retryLabel, region }: {
  page: FeedPageState; label: string; retryLabel: string; region: RefObject<HTMLElement | null>;
}) {
  const errorId = useId();
  const retiredWithFocus = useRef(false);
  const rememberFocus = useCallback((button: HTMLButtonElement | null) => {
    if (!button) return;
    return () => { retiredWithFocus.current = document.activeElement === button; };
  }, []);
  useLayoutEffect(() => {
    if (!page.cursor && retiredWithFocus.current && document.activeElement === document.body) {
      region.current?.focus({ preventScroll: true });
    }
    retiredWithFocus.current = false;
  }, [page.cursor, region]);
  if (!page.cursor) return null;
  return <div className="feed-page-control">
    <button ref={rememberFocus} type="button" className="button secondary" aria-disabled={page.loading || undefined}
      aria-describedby={page.moreError ? errorId : undefined} onClick={() => { if (!page.loading) page.more(); }}>
      {page.loading ? '正在加载…' : page.moreError ? retryLabel : label}
    </button>
    {page.loading && <span className="visually-hidden" role="status">正在加载…</span>}
    {page.moreError && <p id={errorId} className="inline-error" role="alert">{page.moreError}</p>}
  </div>;
}

type FeedRecordOffset = { id: string; offset: number };
type FeedHistoryAnchor = FeedRecordOffset & {
  tool?: FeedRecordOffset;
  standaloneTool?: { rawOpen: boolean; outputTop: number; rawTop: number };
};
const transcriptRecords = '.feed-transcript > [data-feed-item]';
function visibleFeedRecord(viewport: HTMLElement, selector: string) {
  const bounds = viewport.getBoundingClientRect();
  for (const row of viewport.querySelectorAll<HTMLElement>(selector)) {
    const box = row.getBoundingClientRect();
    if (box.bottom > bounds.top && box.top < bounds.bottom) return { row, id: row.dataset.feedItem!, offset: box.top - bounds.top };
  }
  return null;
}
function restoreRecordOffset(viewport: HTMLElement, row: HTMLElement, offset: number) {
  viewport.scrollTop += row.getBoundingClientRect().top - viewport.getBoundingClientRect().top - offset;
}

function FeedResultDrawer({ id, page, execute, revision, active, overlay, onRetry, onClose }: { id: string; page: ReturnType<typeof useFeedPage<FeedRunResult>>; execute: FeedExecute; revision: string; active: boolean; overlay: boolean; onRetry(): void; onClose(): void }) {
  const results = page.items;
  const [selected, select] = useState<FeedRunResult | undefined>(results[0]);
  const [entry, setEntry] = useState<FeedEntry | null>(null), [failure, setFailure] = useState<{ id: string; message: string }>(), [retry, setRetry] = useState(0);
  const readError = failure?.id === selected?.entryId ? failure?.message : undefined;
  const openedEntry = entry?.id === selected?.entryId ? entry : null;
  const readFeedback = readError ? { message: readError, retryLabel: '重试读取结果', onRetry: () => setRetry(value => value + 1) } : null;
  const listFeedback = page.readError ? { message: page.readError, retryLabel: '重试读取列表', onRetry } : null;
  const loadedBodyFeedback = openedEntry ? readFeedback : null;
  const loadedListFeedback = page.loaded ? listFeedback : null;
  const headerFeedback = loadedBodyFeedback && loadedListFeedback
    ? { message: `${loadedListFeedback.message} · ${loadedBodyFeedback.message}`, retryLabel: '重试读取列表和正文', onRetry }
    : loadedBodyFeedback ?? loadedListFeedback;
  const readingList = !listFeedback && !results.length && !selected && !page.loaded;
  const readingBody = !!selected && !openedEntry && !readFeedback;
  const missing = useRef(new Set<string>());
  const heading = useRef<HTMLHeadingElement>(null);
  const drawer = useRef<HTMLDialogElement>(null);
  const resultsList = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const dialog = drawer.current!;
    const focused = document.activeElement;
    const target = focused instanceof HTMLElement && dialog.contains(focused) ? focused : heading.current;
    if (dialog.open) dialog.close();
    if (!active) return;
    if (overlay) dialog.showModal();
    else dialog.show();
    if (overlay || !document.querySelector('dialog:modal')) target?.focus({ preventScroll: true });
  }, [active, overlay]);
  useLayoutEffect(() => {
    const dialog = drawer.current;
    return () => { if (dialog?.open) dialog.close(); };
  }, []);
  useEffect(() => { if (!selected) select(results.find(result => !missing.current.has(result.entryId))); }, [results, selected]);
  useEffect(() => {
    if (!selected) return;
    let cancelled = false;
    setFailure(undefined); setEntry(current => current?.id === selected.entryId ? current : null);
    void execute({ type: 'get_feed_entry', entryId: selected.entryId }).then(reply => {
      if (cancelled) return;
      if (!reply.entry) throw new Error('采集结果未返回正文。');
      setEntry(reply.entry);
    }).catch(caught => {
      if (cancelled) return;
      if (String(caught).includes('信息条目不存在')) {
        setEntry(null);
        missing.current.add(selected.entryId);
        select(undefined);
      } else setFailure({ id: selected.entryId, message: feedErrorMessage(caught) });
    });
    return () => { cancelled = true; };
  }, [selected?.entryId, revision, retry]);
  return <dialog id={id} ref={drawer} className="feed-result-drawer" data-overlay={overlay ? '' : undefined}
    aria-labelledby={`${id}-heading`} onCancel={event => { event.preventDefault(); onClose(); }}
    onKeyDown={event => { if (!overlay && event.key === 'Escape' && !event.defaultPrevented) { event.stopPropagation(); onClose(); } }}>
    <header>
      <h2 id={`${id}-heading`} ref={heading} tabIndex={-1}>执行结果</h2>
      {headerFeedback && <ReadingFailure compact {...headerFeedback} />}
      <button type="button" className="icon-button" aria-label="关闭执行结果" onClick={onClose}><Icon name="close" size={18} /></button>
    </header>
    {listFeedback && !page.loaded && <ReadingFailure {...listFeedback} />}
    <nav ref={resultsList} className="feed-result-list scroll-edge" aria-label="已保存成果" tabIndex={0} onScroll={updateScrollEdge}>
      <ReadingStatus label={readingList ? '正在读取结果…' : ''} />
      {readingList && <ReadingPlaceholder kind="list" />}
      {results.filter(result => !missing.current.has(result.entryId)).map(result => <button type="button" key={result.discoveryId} data-result-id={result.entryId} aria-pressed={selected?.discoveryId === result.discoveryId} onClick={() => select(result)}><span title={result.title}>{result.title}</span><time dateTime={result.collectedAt}>{feedTime(result.collectedAt)}</time></button>)}
      <FeedPageControl page={page} region={resultsList} label="加载更多结果" retryLabel="重试加载更多结果" />
    </nav>
    {!listFeedback && !results.length && !selected && page.loaded && <p className="muted" role="status">暂无已保存的执行结果</p>}
    <div className="feed-result-drawer-content" aria-label="结果正文" tabIndex={0}>
      <ReadingStatus label={readingBody ? '正在读取结果…' : ''} />
      {selected && <FeedResultContent key={selected.entryId} title={openedEntry?.title ?? selected.title} collectedAt={selected.collectedAt}>
        {openedEntry ? <ProjectMarkdown text={openedEntry.body} />
          : readFeedback ? <ReadingFailure {...readFeedback} />
          : <ReadingPlaceholder kind="body" />}
      </FeedResultContent>}
    </div>
  </dialog>;
}
function feedTool(item: FeedConversationEntry) {
  return ['commandExecution', 'mcpToolCall', 'dynamicToolCall', 'fileChange', 'webSearch'].includes((item.rawItem as { type?: string } | undefined)?.type ?? '');
}
function feedRunActive(run?: FeedRun) { return !!run && ['starting', 'running'].includes(run.status); }
function toolSummary(item: FeedConversationEntry, run?: FeedRun) {
  const raw = item.rawItem as Record<string, any>;
  const failed = raw.status === 'failed' || raw.success === false || typeof raw.exitCode === 'number' && raw.exitCode !== 0;
  const status = failed ? '失败' : raw.status === 'declined' ? '已拒绝' : !item.completed ? feedRunActive(run) ? '正在执行' : '尚未完成' : '已完成';
  const labels: Record<string, string> = {
    commandExecution: `运行命令 ${raw.command ?? ''}`,
    mcpToolCall: `使用 ${raw.server ?? 'MCP'} 集成 ${raw.tool ?? ''}`,
    dynamicToolCall: `调用工具 ${raw.tool ?? ''}`,
    fileChange: `编辑文件 ${Array.isArray(raw.changes) ? raw.changes.map(change => change?.path).filter(Boolean).join('、') : ''}`,
    webSearch: `搜索 ${raw.action?.query ?? raw.action?.queries?.join('、') ?? raw.query ?? raw.action?.url ?? ''}`
  };
  return { label: `${status} · ${labels[raw.type]}`, failed, icon: raw.type === 'commandExecution' ? 'terminal' as const : raw.type === 'fileChange' ? 'note' as const : raw.type === 'webSearch' ? 'search' as const : 'nodes' as const };
}
export function FeedMessage({ item, run, activeAgent = 'codex' }: { item: FeedConversationEntry; run?: FeedRun; activeAgent?: NativeAgentId }) {
  const type = (item.rawItem as { type?: string } | undefined)?.type;
  if (['sessionConfiguration', 'runtimeCapabilities'].includes(type ?? '')) return null;
  const agentName = agentDisplayName(run?.agent ?? activeAgent);
  const source = item.id.startsWith('input:') ? !run ? '会话输入' : run.trigger === 'schedule' ? '定时执行' : run.trigger === 'catchup' ? '补跑' : '你' : { user: '你', assistant: agentName, system: '系统 / 工具', unknown: '来源未确认' }[item.source];
  const tool = feedTool(item) ? toolSummary(item, run) : null, thinking = type === 'reasoning', thinkingActive = !item.completed && feedRunActive(run);
  const label = tool?.label ?? `${thinkingActive ? '正在思考' : item.completed ? '思考' : '思考（尚未完成）'}${item.text ? ` · ${item.text.split('\n').find(line => line.trim()) ?? ''}` : ''}`;
  return <article className={`feed-message${source === '你' ? ' feed-message-user' : ''}${tool || thinking ? ' feed-activity' : ''}`} data-feed-item={item.id} aria-label={source === '你' ? '你' : undefined}>
    {!tool && !thinking && source !== '你' && source !== agentName && <p className="feed-message-meta">{source} · {feedTime(item.createdAt)}{!item.completed && ' · 尚未完成'}</p>}
    {tool || thinking ? <details className={tool ? `native-tool${tool.failed ? ' feed-activity-failed' : ''}` : 'native-reasoning'} open={thinking && thinkingActive}><summary><Icon name={tool?.icon ?? 'bolt'} size={16} /><span className="feed-activity-label" title={label}>{label}</span><Icon name="chevron" size={12} /></summary>{tool ? <pre className="native-output">{item.text}</pre> : <ProjectMarkdown text={item.text} />}<details className="feed-activity-record"><summary>详细记录</summary><pre className="native-output">{JSON.stringify(item.rawItem, null, 2)}</pre></details></details>
      : <ProjectMarkdown text={item.text} />}
  </article>;
}
function FeedActivityGroup({ items, run, recordId, activeAgent = 'codex' }: { items: FeedConversationEntry[]; run?: FeedRun; recordId: string; activeAgent?: NativeAgentId }) {
  const failed = items.filter(item => toolSummary(item).failed).length, pending = items.filter(item => !item.completed).length;
  const kinds = [...new Set(items.map(item => { const raw = item.rawItem as Record<string, any>; return raw.type === 'commandExecution' ? '运行命令' : raw.type === 'fileChange' ? '编辑文件' : raw.type === 'webSearch' ? '搜索' : raw.type === 'mcpToolCall' ? `${raw.server ?? 'MCP'} 集成` : '调用工具'; }))];
  const label = `${items.length} 项工具操作 · ${kinds.join('、')}${pending ? ` · ${pending} 项${feedRunActive(run) ? '正在执行' : '尚未完成'}` : ''}${failed ? ` · ${failed} 项失败` : ''}`;
  return <details className="feed-activity-group" data-feed-item={recordId}><summary><Icon name="nodes" size={16} /><span className="feed-activity-label" title={label}>{label}</span><Icon name="chevron" size={12} /></summary><div className="feed-activity-list" role="region" aria-label="工具操作明细" tabIndex={0}>{items.map(item => <FeedMessage key={item.id} item={item} run={run} activeAgent={activeAgent} />)}</div></details>;
}
const emptyMessage = { text: '', model: undefined as string | null | undefined, reasoningEffort: undefined as string | null | undefined };
export function FeedCollection({ detail, execute, onBack, onError, memory, notionDirectory, revision = 0, disabled = false, active = true, activeAgent = 'codex', onRefresh }: { detail: FeedCollectionDetail; execute: FeedExecute; onBack(): void; onError(message: string): void; memory?: FeedFormMemory; notionDirectory: FeedNotionDirectory; revision?: number | string; disabled?: boolean; active?: boolean; activeAgent?: NativeAgentId; onRefresh?(): void }) {
  const c = detail.collection;
  const agentName = agentDisplayName(activeAgent);
  const notionSupported = activeAgent === 'codex';
  const [error, setError] = useState(''), [refresh, setRefresh] = useState(0);
  const [entries, setEntries] = useState<Record<string, FeedEntry>>({});
  const [entryErrors, setEntryErrors] = useState<Record<string, string>>({});
  const [resultsOpen, setResultsOpen] = useState(false), resultsTrigger = useRef<HTMLButtonElement>(null);
  const [compactResults, setCompactResults] = useState(false), collectionBody = useRef<HTMLDivElement>(null);
  const [notionOpen, setNotionOpen] = useState(false);
  const notionTrigger = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (!notionSupported) setNotionOpen(false); }, [notionSupported]);
  const effectiveNotionOpen = notionSupported && notionOpen;
  function closeResults() {
    setResultsOpen(false);
    requestAnimationFrame(() => resultsTrigger.current?.focus({ preventScroll: true }));
  }
  const viewport = useRef<HTMLDivElement>(null), following = useRef(true);
  const historyAnchor = useRef<FeedHistoryAnchor | null>(null);
  const previousGroupKeys = useRef(new Set<string>());
  const heading = useRef<HTMLHeadingElement>(null), alive = useRef(true), activeRef = useRef(active); activeRef.current = active;
  useLayoutEffect(() => { heading.current?.focus(); return () => { alive.current = false; }; }, []);
  useLayoutEffect(() => {
    const body = collectionBody.current!;
    const update = () => setCompactResults(body.clientWidth <= 1050);
    const observer = new ResizeObserver(update);
    update();
    observer.observe(body);
    return () => observer.disconnect();
  }, []);
  function fail(message: string) { if (alive.current) { setError(message); if (activeRef.current) onError(message); } }
  function refreshed() { setError(''); setRefresh(n => n + 1); onRefresh?.(); }
  const version = `${revision}:${refresh}`;
  function rememberVisibleRecord() {
    const scroll = viewport.current;
    if (!scroll || !scroll.clientHeight) return;
    const record = visibleFeedRecord(scroll, transcriptRecords);
    if (!record) return;
    const { row, id, offset } = record;
    const tools = row instanceof HTMLDetailsElement && row.open ? row.querySelector<HTMLElement>('.feed-activity-list') : null;
    const tool = tools && visibleFeedRecord(tools, ':scope > [data-feed-item]');
    const standalone = row.classList.contains('feed-activity') && row.querySelector('.native-tool[open]');
    const raw = standalone ? standalone.querySelector('.feed-activity-record[open]') : null;
    historyAnchor.current = {
      id, offset,
      tool: tool ? { id: tool.id, offset: tool.offset } : undefined,
      standaloneTool: standalone ? {
        rawOpen: !!raw,
        outputTop: standalone.querySelector('.native-output')?.scrollTop ?? 0,
        rawTop: raw?.querySelector('.native-output')?.scrollTop ?? 0,
      } : undefined,
    };
    following.current = false;
  }
  const history = useFeedPage<FeedConversationEntry>({ type: 'read_feed_history', collectionId: c.id }, 'history', execute, version, fail, {
    localMoreError: true, beforeMoreCommit: rememberVisibleRecord,
  });
  const results = useFeedPage<FeedRunResult>({ type: 'list_feed_results', collectionId: c.id }, 'results', execute, version, fail, { localMoreError: true, localReadError: true });
  const runs = useFeedPage<FeedRun>({ type: 'list_feed_runs', collectionId: c.id }, 'runs', execute, version, fail);
  useEffect(() => {
    if (!error && runs.cursor && !runs.loading && history.items.some(item => item.id.startsWith('input:') && item.runId && !runs.items.some(run => run.id === item.runId))) runs.more();
  }, [error, history.items, runs.items, runs.cursor, runs.loading]);
  const resultIds = JSON.stringify(results.items.map(item => item.entryId));
  useEffect(() => {
    let cancelled = false;
    void Promise.all((JSON.parse(resultIds) as string[]).map(async entryId => {
      try {
        const { entry } = await execute({ type: 'get_feed_entry', entryId });
        if (!entry) throw new Error('采集结果未返回正文。');
        return { entryId, entry };
      } catch (error) {
        return { entryId, error: feedErrorMessage(error) };
      }
    })).then(values => {
      if (cancelled) return;
      setEntries(previous => Object.fromEntries(values.flatMap(({ entryId, entry, error }) => {
        const availableEntry = entry ?? (error?.includes('信息条目不存在') ? undefined : previous[entryId]);
        return availableEntry ? [[entryId, availableEntry]] : [];
      })));
      setEntryErrors(Object.fromEntries(values.flatMap(({ entryId, error }) => error ? [[entryId, error]] : [])));
    });
    return () => { cancelled = true; };
  }, [c.id, resultIds, version]);
  const message = useFeedForm(`collection:${c.id}:message`, emptyMessage, memory);
  const feedback = message.value.messageFeedback;
  const messageError = feedback?.kind === 'error' ? feedback.text : '';
  const retryMessage = !!message.value.pending && !message.busy;
  const sendLabel = message.busy ? '发送中…' : retryMessage ? '重试原消息' : '发送';
  const capabilities = { ...c.capabilities, ...(message.value.fields.model !== undefined ? { model: message.value.fields.model } : {}), ...(message.value.fields.reasoningEffort !== undefined ? { reasoningEffort: message.value.fields.reasoningEffort } : {}) };
  const action = useFeedForm(`collection:${c.id}:action`, {}, memory);
  async function perform(command: FeedCommand) { setError(''); try { await action.submit(command, execute, {}); refreshed(); } catch (caught) { fail(String(caught)); } }
  async function send() {
    try {
      const reply = await message.submit({ type: 'send_feed_message', collectionId: c.id, requestId: crypto.randomUUID(), input: { text: message.value.fields.text, capabilities } }, execute, emptyMessage);
      if (reply) refreshed();
    }
    catch { /* The form associates the error or uncertain receipt with this submission. */ }
  }
  const blocked = disabled;
  const notionBusy = detail.notionBusy;
  const queued = runs.items.filter(run => ['queued', 'waiting_account'].includes(run.status));
  const admittedMessage = feedback?.kind === 'accepted' ? queued.find(run => run.id === feedback.runId && run.id !== detail.activeRun?.id) : undefined;
  const queueNotice = admittedMessage?.status === 'waiting_account' ? '消息已排队，等待连接' : admittedMessage ? '消息已排队' : '';
  const sendNotice = retryMessage ? '原消息回执尚未确认。重试会使用原消息的内容。' : messageError || queueNotice;
  const rejectedMessage = !!messageError && !retryMessage;
  const transcript = orderedConversation([
    ...history.items.map(item => ({ id: item.id, seq: item.seq, createdAt: item.createdAt, item, result: null as FeedRunResult | null })),
    ...results.items.map(result => ({ id: `result:${result.discoveryId}`, seq: result.discoveryId, createdAt: result.collectedAt, item: null as FeedConversationEntry | null, result }))
  ]);
  const groups: (typeof transcript)[] = [];
  for (const entry of transcript) {
    const previous = groups.at(-1)?.at(-1)?.item;
    if (entry.item && previous && feedTool(entry.item) && feedTool(previous) && entry.item.runId && entry.item.runId === previous.runId && entry.item.turnId === previous.turnId) groups.at(-1)!.push(entry);
    else groups.push([entry]);
  }
  // The same tool group can gain entries at either end without losing its open details.
  const groupKeys = groups.map(group => (group.length > 1 ? group.find(entry => previousGroupKeys.current.has(entry.id)) : undefined)?.id ?? group[0].id);
  useLayoutEffect(() => {
    previousGroupKeys.current = new Set(groupKeys.filter((_key, index) => groups[index].length > 1));
  });
  useLayoutEffect(() => {
    const scroll = viewport.current;
    if (!scroll) return;
    const anchor = historyAnchor.current;
    historyAnchor.current = null;
    if (anchor) {
      const record = scroll.querySelector<HTMLElement>(`[data-feed-item="${CSS.escape(anchor.id)}"]`);
      const row = record?.closest<HTMLElement>(transcriptRecords);
      if (!record || !row) return;
      if (row instanceof HTMLDetailsElement && (anchor.tool || row !== record)) {
        row.open = true;
        // A formerly separate record remounts inside the joined group.
        if (row !== record && anchor.standaloneTool) {
          const detail = record.querySelector<HTMLDetailsElement>('.native-tool');
          if (detail) {
            detail.open = true;
            const raw = detail.querySelector<HTMLDetailsElement>('.feed-activity-record');
            if (raw) raw.open = anchor.standaloneTool.rawOpen;
            const output = detail.querySelector('.native-output');
            if (output) output.scrollTop = anchor.standaloneTool.outputTop;
            const rawOutput = raw?.querySelector('.native-output');
            if (rawOutput) rawOutput.scrollTop = anchor.standaloneTool.rawTop;
          }
        }
        const tools = row.querySelector<HTMLElement>('.feed-activity-list');
        const tool = anchor.tool ? tools?.querySelector<HTMLElement>(`[data-feed-item="${CSS.escape(anchor.tool.id)}"]`) : record;
        // Move a deeply scrolled standalone record into the inner viewport before aligning the transcript.
        if (tools && tool) restoreRecordOffset(tools, tool, anchor.tool?.offset ?? Math.min(anchor.offset, 0));
      }
      restoreRecordOffset(scroll, record, anchor.offset);
    } else if (following.current) scroll.scrollTop = scroll.scrollHeight;
  }, [history.items, results.items, entries, detail.requests]);
  return <section className="feed-collection" aria-label="采集详情">
    <header><button className="text-button feed-back" onClick={onBack}><Icon name="back" size={16} />返回信息流</button><h2 ref={heading} tabIndex={-1}>{c.name}</h2><details className="feed-plan" aria-label="采集目标与计划"><summary>目标与计划<span>{scheduleLabel(c.schedule)}</span></summary><p>{c.instruction || '待沟通目标'}</p><p className="muted">{c.nextDueAt && `下次 ${feedTime(c.nextDueAt, c.schedule.frequency === 'manual' ? undefined : c.schedule.timeZone)}`}</p>{c.directory && <p className="muted">工作目录：{c.directory}</p>}</details><button ref={notionTrigger} type="button" className="button secondary compact feed-notion-trigger" disabled={disabled || !notionSupported} title={notionSupported ? undefined : 'Notion 集成目前仅支持 Codex 运行时'} onClick={() => setNotionOpen(true)}>Notion</button><button ref={resultsTrigger} type="button" className="button secondary compact feed-results-trigger" disabled={disabled} aria-expanded={resultsOpen} aria-controls={`feed-results-${c.id}`} onClick={() => resultsOpen ? closeResults() : setResultsOpen(true)}>执行结果</button></header>
    {notionSupported && (c.notion || effectiveNotionOpen) && <FeedNotion open={effectiveNotionOpen} collection={c} execute={execute} revision={JSON.stringify(c.notion)} login={detail.notionLogin} disabled={blocked || notionBusy} executing={notionBusy} cache={notionDirectory} onSaved={refreshed} onClose={() => { setNotionOpen(false); requestAnimationFrame(() => notionTrigger.current?.focus({ preventScroll: true })); }} />}
    <div className="feed-collection-body" ref={collectionBody}>
    <section className="feed-conversation" aria-label={`与 ${agentName} 对话`}>
      <div className="feed-conversation-history" ref={viewport} role="region" aria-label="对话记录" tabIndex={-1}
        onScroll={event => { const e = event.currentTarget; following.current = e.scrollHeight - e.scrollTop - e.clientHeight < 48; }}>
      <div className="feed-transcript">
    <FeedPageControl page={history} region={viewport} label="加载更早对话" retryLabel="重试加载更早对话" />
    {detail.activeRun && <p role="status">{feedRunLabel(detail.activeRun)}</p>}
    {queued.some(run => run.status === 'waiting_account') && <p role="status">正在重新连接 {agentName}；已排队输入会保留。</p>}
    {detail.runtime?.error && <p className="inline-error" role="status">{detail.runtime.error}</p>}
    {detail.attention.filter(run => run.status === 'failed').map(run => <p className="inline-error" role="status" key={run.id}>{run.error || '执行失败，请在对话中重试。'}</p>)}
    {error && <p className="inline-error" role="alert">{error}<button className="text-button" onClick={refreshed}>重试读取</button></p>}
    {!resultsOpen && results.readError && <ReadingFailure message={results.readError} retryLabel="重试读取列表" onRetry={refreshed} />}
    <div className="feed-actions">
      {action.value.pending && !action.busy && <button className="button secondary" disabled={disabled} onClick={() => void perform(action.value.pending!.command)}>重试原操作</button>}
      {detail.activeRun && <button className="button secondary" disabled={disabled || action.busy} onClick={() => void perform({ type: detail.activeRun!.status === 'needs_reconciliation' ? 'reconcile_feed_run' : 'stop_feed_run', runId: detail.activeRun!.id, requestId: crypto.randomUUID() })}>{detail.activeRun.status === 'needs_reconciliation' ? '核对原生执行' : '停止本次运行'}</button>}
      {c.queueHeld && <button className="button secondary" disabled={blocked || action.busy} onClick={() => void perform({ type: 'continue_feed_queue', collectionId: c.id, requestId: crypto.randomUUID() })}>继续队列</button>}
    </div>
    {c.queueHeld && <p role="status">队列待继续</p>}
    {detail.attention.filter(run => run.status === 'steered').map(run => <p className="inline-error" role="status" key={run.id}>{run.error || '插队结果待核对。'}<button className="text-button" disabled={blocked || action.busy} onClick={() => void perform({ type: 'reconcile_feed_run', runId: run.id, requestId: crypto.randomUUID() })}>核对插队</button></p>)}
    {queued.map(run => <div className="feed-queued" key={run.id}><span>{feedRunLabel(run)}：{run.inputSnapshot.text || '定时采集'}{run.error && <small role="status">{run.error}</small>}</span>{run.trigger === 'message' && detail.activeRun?.status === 'running' && !c.queueHeld && <button className="text-button" disabled={blocked || action.busy} onClick={() => void perform({ type: 'steer_feed_run', runId: run.id, activeRunId: detail.activeRun!.id, requestId: crypto.randomUUID() })}>插队</button>}<button className="text-button" disabled={blocked || action.busy} onClick={() => void perform({ type: 'cancel_feed_run', runId: run.id, requestId: crypto.randomUUID() })}>撤回排队输入</button></div>)}
    {detail.queuedCount > queued.length && runs.cursor && <button className="text-button" disabled={runs.loading} onClick={() => void runs.more()}>更多排队输入</button>}
        {detail.requests.map(({ key, request }) => <NativeRequestCard key={key} request={{ ...request, key }} onRespond={async result => { await execute({ type: 'respond_feed_native', collectionId: c.id, requestKey: key, result }); refreshed(); }} onError={fail} onOpenUrl={url => void window.mixcat.openExternal?.(url).catch(caught => fail(String(caught)))} />)}
        <ReferenceNavigation.Provider value={null}>{groups.map((group, index) => {
          const { id, item, result } = group[0];
          const run = item ? runs.items.find(run => run.id === item.runId) : undefined;
          const groupKey = groupKeys[index];
          const entry = result && entries[result.entryId], entryError = result && entryErrors[result.entryId];
          return group.length > 1 ? <FeedActivityGroup key={groupKey} recordId={groupKey} items={group.map(entry => entry.item!)} run={run} activeAgent={activeAgent} /> : item ? <FeedMessage key={id} item={item} run={run} activeAgent={activeAgent} /> : <div key={id} data-feed-item={id}>
            {result && entry ? <FeedResult entry={entry} collectedAt={result.collectedAt} />
              : entryError ? <ReadingFailure message={entryError} retryLabel="重试读取结果" onRetry={refreshed} />
              : <p role="status">正在读取结果…</p>}
          </div>;
        })}</ReferenceNavigation.Provider>
        {!transcript.length && <p className="muted">和 {agentName} 沟通你想持续关注的内容。</p>}
        </div>
        </div>
        <form className="feed-message-form" onSubmit={event => { event.preventDefault(); void send(); }}>
          {!message.busy && sendNotice && <div className="feed-message-notice" data-state={retryMessage ? 'unconfirmed' : rejectedMessage ? 'failed' : 'queued'}>
            <p role={rejectedMessage ? 'alert' : 'status'}><Icon name={retryMessage || rejectedMessage ? 'alert' : 'check'} size={14} />{sendNotice}</p>
            {retryMessage && messageError && <details><summary>错误详情</summary><p>{messageError}</p></details>}
          </div>}
          <textarea id={`feed-composer-${c.id}`} aria-label="继续沟通目标" placeholder={`向 ${agentName} 发送消息`} value={message.value.fields.text}
            onChange={event => message.change({ ...message.value.fields, text: event.target.value })}
            onKeyDown={event => submitFeedOnEnter(event, text => message.change({ ...message.value.fields, text }))} rows={3} />
          <div className="feed-composer-footer">
            <div className="feed-composer-controls">
              <FeedModelPicker value={capabilities} execute={execute} collectionId={c.id} activeAgent={activeAgent} disabled={blocked || message.busy}
                onChange={patch => message.change({ ...message.value.fields, ...patch })} />
              <button type="submit" className="button primary feed-send" aria-label={sendLabel}
                disabled={blocked || message.busy || !retryMessage && !message.value.fields.text.trim()}>{sendLabel}</button>
            </div>
          </div>
        </form>
      </section>
      {resultsOpen && <FeedResultDrawer id={`feed-results-${c.id}`} page={results} execute={execute} revision={version} active={active} overlay={compactResults && !effectiveNotionOpen} onRetry={refreshed} onClose={closeResults} />}
    </div>
  </section>;
}
