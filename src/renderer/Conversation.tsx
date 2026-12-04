import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ConversationEntry, MessageSummary, TaskView } from '../shared/types';
import { orderedConversation } from '../shared/conversation-order';
import { fields } from '../shared/native-records';
import { ProjectMarkdown, ReferenceNavigation } from './ProjectMarkdown';
import { Icon } from './Icon';
import { PixelIcon } from './PixelIcon';
import { LinkAction } from './LinkAction';
import { NodeAvatar, nodeSourceIdentifier, type NodeIdentityRecord } from './NodeAvatar';
import { itemNumber } from '../shared/project-items';
import { ConversationPlan, ExecutionRecordGroup, WebSearchDetails, WebSearchTrail, readPlanSteps, readWebSearch, recordError, useArrivingRecords } from './ConversationProcess';
import { toggleDisclosureWithSpace } from './workspace-disclosure';
export { orderedConversation } from '../shared/conversation-order';
export function entryResources(entry: ConversationEntry, projectRoot?: string): { label: string; path?: string; url?: string }[] {
  const result: { label: string; path?: string; url?: string }[] = [];
  const add = (label: string, value: unknown) => {
    if (typeof value !== 'string' || !value) return;
    if (/^https?:\/\//i.test(value)) result.push({ label, url: value });
    else if (/^(?:[a-z]:[\\/]|\/)/i.test(value)) result.push({ label, path: value });
  };
  const content: any = entry.direction === 'input' && entry.messageId ? null : entry.content;
  if (projectRoot) for (const attachment of entry.attachments ?? []) add(`打开附件：${attachment.name}`, `${projectRoot.replace(/[\\/]+$/, '')}/${attachment.relativePath}`);
  const items = Array.isArray(content) ? content : Array.isArray(content?.input) ? content.input : [content];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (item.mixcatAttachment) add(`打开附件：${item.mixcatAttachment.name}`, item.mixcatAttachment.path);
    add('查看图片', item.savedPath);
    if (['imageView', 'localImage', 'localAudio', 'mention'].includes(item.type)) add('打开附件', item.path);
    if (['image', 'audio', 'resource_link'].includes(item.type)) add(typeof item.name === 'string' ? item.name : '打开资源', item.url ?? item.uri);
    for (const change of Array.isArray(item.changes) ? item.changes : []) add('查看文件', change?.path);
    for (const block of Array.isArray(item.result?.content) ? item.result.content : []) {
      if (block?.type === 'resource_link') add(typeof block.name === 'string' ? block.name : '打开资源', block.uri);
    }
  }
  return result.filter((resource, index) => result.findIndex(other => other.path === resource.path && other.url === resource.url) === index);
}

const deliveryLabels: Record<string, string> = { queued: '排队中', running: '运行中', paused: '已暂停', waiting_source: '等待来源完成', waiting_review: '等待人工核对', completed: '已完成', failed: '失败', cancelled: '已取消', needs_reconciliation: '状态待核对' };
const finishedEventLabels: Record<string, string> = { ...deliveryLabels, canceled: '已取消', interrupted: '已中断', declined: '已拒绝' };
const executingEventStatuses = new Set(['inProgress', 'running', 'started']);
function isExecutingEvent(entry: ConversationEntry) {
  return executingEventStatuses.has(entry.status ?? '');
}

function isFailedExecution(entry: ConversationEntry) {
  const item = (entry.rawItem ?? entry.content) as { type?: string; exitCode?: unknown } | null;
  return entry.status === 'failed' || ((!entry.status || entry.status === 'completed') && item?.type === 'commandExecution'
    && typeof item.exitCode === 'number' && item.exitCode !== 0);
}
function isCurrentExecution(entry: ConversationEntry, task: TaskView | undefined): task is TaskView {
  return task?.status === 'running' && entry.taskId === task.id && entry.nodeId === task.nodeId
    && !!entry.threadId && entry.threadId === task.threadId
    && (entry.resumeActionId === undefined || entry.resumeActionId === (task.resumeActionId ?? null));
}

function isCurrentTurn(entry: ConversationEntry, task: TaskView | undefined) {
  return isCurrentExecution(entry, task) && !!entry.turnId && entry.turnId === task.turnId;
}

export function isCurrentActivity(entry: ConversationEntry, task: TaskView | undefined, entries: readonly ConversationEntry[]) {
  if (entry.completedAt || !isExecutingEvent(entry) || !isCurrentExecution(entry, task)) return false;
  if (entry.turnId) return entry.turnId === task.turnId;
  const item = (entry.rawItem ?? entry.content) as { type?: string } | null;
  if (item?.type !== 'hookExecution') return false;
  if (entry.resumeActionId !== undefined) return true;
  // Older thread-scoped hooks can be tied to a turn when they follow its input.
  return entries.some(input => input.direction === 'input' && input.taskId === task.id
    && input.turnId === task.turnId && input.seq < entry.seq);
}

function activityLine(value: unknown) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function activityLabel(label: string, value: unknown) {
  const detail = activityLine(value);
  return detail ? `${label} · ${detail}` : label;
}

export function describeCurrentActivity(entry: ConversationEntry) {
  const raw = entry.rawItem ?? entry.content;
  const item = fields(raw);
  switch (item?.type) {
    case 'plan': {
      const step = readPlanSteps(item.plan)?.find(step => step.status === 'inProgress');
      return step ? activityLabel('执行步骤', step.step) : '更新执行计划';
    }
    case 'webSearch': {
      const search = readWebSearch(item, entryResources(entry), { includeDisplayQuery: false });
      return search ? activityLabel(search.action, search.queries[0] ?? search.sources[0]?.address) : '检索资料';
    }
    case 'commandExecution': return activityLine(item.command) || '执行命令';
    case 'fileChange': return '修改文件';
    case 'mcpToolCall':
    case 'dynamicToolCall': return activityLabel('调用工具', item.tool);
    case 'hookExecution': return activityLabel('运行钩子', fields(item.run)?.eventName);
    default: return activityLine(raw) || '执行操作';
  }
}

function hasExecutionScope(entry: ConversationEntry) {
  return entry.direction === 'event' && !!entry.threadId && !!entry.turnId;
}
function sameExecution(previous: ConversationEntry, entry: ConversationEntry) {
  return previous.taskId === entry.taskId && previous.nodeId === entry.nodeId && previous.threadId === entry.threadId
    && previous.turnId === entry.turnId && (previous.resumeActionId ?? null) === (entry.resumeActionId ?? null);
}
function continuesExecution(previous: ConversationEntry | undefined, entry: ConversationEntry) {
  return previous?.direction === 'event' && hasExecutionScope(entry) && sameExecution(previous, entry);
}

function executionScopeKey({ nodeId, threadId, turnId, taskId, resumeActionId }: ConversationEntry) {
  return JSON.stringify([nodeId, threadId, turnId, taskId, resumeActionId ?? null]);
}

function searchTrails(entries: readonly ConversationEntry[]) {
  type SearchTrail = { key: string; entries: ConversationEntry[] };
  const trailsByScope = new Map<string, SearchTrail>();
  const trailsByEntry = new Map<string, SearchTrail>();
  for (const entry of entries) {
    const item = (entry.rawItem ?? entry.content) as { type?: unknown } | null;
    if (entry.direction !== 'event' || item?.type !== 'webSearch') continue;
    const key = hasExecutionScope(entry) ? executionScopeKey(entry) : entry.id;
    const trail = trailsByScope.get(key) ?? { key, entries: [] };
    trail.entries.push(entry);
    trailsByScope.set(key, trail);
    trailsByEntry.set(entry.id, trail);
  }
  return trailsByEntry;
}

export function ConversationFeed({ entries, nodes, tasks = [], messages = [], projectRoot, selectedNodeId, locatedEntryId, locationRequest, latestRequest, jumpTarget, projectTimeline = false, animateLive = false, onOpen, onRetry, onLocateMessage, onReturnToNode, onCopy }: { entries: ConversationEntry[]; nodes: NodeIdentityRecord[]; tasks?: TaskView[]; messages?: MessageSummary[]; projectRoot?: string; selectedNodeId?: string; locatedEntryId?: string; locationRequest?: object; latestRequest?: object; jumpTarget?: HTMLDivElement | null; projectTimeline?: boolean; animateLive?: boolean; onOpen: (nodeId: string, resource: { path?: string; url?: string }) => void; onRetry?: (task: TaskView) => void; onLocateMessage?: (messageId: string) => void; onReturnToNode?: (nodeId: string) => void; onCopy?: (id: string, text: string, trigger: HTMLButtonElement) => void }) {
  const ordered = orderedConversation(entries.filter(entry => entry.direction !== 'event' || !['executionProvenance', 'sessionConfiguration'].includes((entry.rawItem as any)?.type ?? (entry.content as any)?.type)));
  const navigation = useContext(ReferenceNavigation);
  const feed = useRef<HTMLDivElement>(null);
  const focusedRequest = useRef<object | null>(null);
  const consumedLatestRequest = useRef<object | null>(null);
  const followingLatest = useRef(true);
  const locatedScrollTop = useRef<number | null>(null);
  const executionGroupKeys = useRef({ entries: new Map<string, string>(), nextId: 0 });
  const openHistoryTools = useRef(new Set<string>());
  const [awayFromLatest, setAwayFromLatest] = useState(false);
  const jumpButton = useRef<HTMLButtonElement>(null);
  const wasReadingHistory = useRef(false);
  const arrivals = useArrivingRecords(ordered.map(entry => entry.id), selectedNodeId, animateLive && !projectTimeline);
  useLayoutEffect(() => {
    const enteredHistory = awayFromLatest && !wasReadingHistory.current;
    wasReadingHistory.current = awayFromLatest;
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const arrow = jumpButton.current?.querySelector('svg');
    if (!enteredHistory || !animateLive || motion.matches || !arrow) return;
    const entrance = arrow.animate([{ transform: 'translateY(-2px)' }, { transform: 'none' }],
      { duration: 120, easing: 'steps(2, end)' });
    const stopIfReduced = () => { if (motion.matches) entrance.cancel(); };
    motion.addEventListener('change', stopIfReduced);
    return () => {
      motion.removeEventListener('change', stopIfReduced);
      entrance.cancel();
    };
  }, [animateLive, awayFromLatest, jumpTarget]);
  useLayoutEffect(() => {
    const content = feed.current, viewport = content?.closest<HTMLElement>('.session-scroll');
    if (!content || !viewport) return;
    locatedScrollTop.current = null;
    const distanceFromLatest = () => viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
    const updateFollowing = () => {
      const atLatest = distanceFromLatest() <= 24;
      followingLatest.current = atLatest;
      setAwayFromLatest(!atLatest);
    };
    const observer = new ResizeObserver(() => {
      if (!viewport.clientHeight || locatedScrollTop.current !== null) return;
      if (followingLatest.current) viewport.scrollTop = viewport.scrollHeight;
      updateFollowing();
    });
    const onScroll = () => {
      // Ignore the scroll event generated by revealing the explicit location itself.
      if (!viewport.clientHeight || viewport.scrollTop === locatedScrollTop.current) return;
      locatedScrollTop.current = null;
      updateFollowing();
    };
    const resumeAtBottom = (event: Event) => {
      if (event.defaultPrevented || locatedScrollTop.current === null || !viewport.clientHeight || distanceFromLatest() > 1) return;
      const scrollable = /^(auto|scroll|overlay)$/;
      for (const target of event.composedPath()) {
        if (target === viewport) break;
        if (!(target instanceof HTMLElement)) continue;
        if (target.isContentEditable || target.matches('input, textarea, select')) return;
        const { overflowX, overflowY } = getComputedStyle(target);
        if ((scrollable.test(overflowY) && target.scrollHeight > target.clientHeight)
          || (scrollable.test(overflowX) && target.scrollWidth > target.clientWidth)) return;
      }
      // Native scrolling emits no scroll event when the conversation is already clamped to the bottom.
      locatedScrollTop.current = null;
      updateFollowing();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'End' && !event.isComposing && !event.shiftKey && !event.altKey) resumeAtBottom(event);
    };
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY > Math.abs(event.deltaX) && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) resumeAtBottom(event);
    };
    observer.observe(content.parentElement!);
    observer.observe(viewport);
    viewport.addEventListener('scroll', onScroll, { passive: true });
    viewport.addEventListener('keydown', onKeyDown);
    viewport.addEventListener('wheel', onWheel, { passive: true });
    return () => {
      observer.disconnect();
      viewport.removeEventListener('scroll', onScroll);
      viewport.removeEventListener('keydown', onKeyDown);
      viewport.removeEventListener('wheel', onWheel);
    };
  }, [selectedNodeId]);
  useLayoutEffect(() => {
    if (!latestRequest || consumedLatestRequest.current === latestRequest) return;
    const viewport = feed.current?.closest<HTMLElement>('.session-scroll');
    if (!viewport) return;
    consumedLatestRequest.current = latestRequest;
    // An explicit move to the latest record supersedes an older location request.
    focusedRequest.current = locationRequest ?? null;
    locatedScrollTop.current = null;
    followingLatest.current = true;
    setAwayFromLatest(false);
    viewport.scrollTop = viewport.scrollHeight;
  }, [latestRequest]);
  function focusEntry(id: string | undefined) {
    if (!id) return false;
    const entry = [...(feed.current?.querySelectorAll<HTMLElement>('[data-entry-id]') ?? [])].find(element => element.dataset.entryId === id);
    if (!entry) return false;
    const group = entry.closest<HTMLDetailsElement>('.execution-log');
    // A location jump must expose the target before scrolling and focusing it.
    const historyDisclosure = group?.classList.contains('workspace-disclosure') ? group : null;
    historyDisclosure?.setAttribute('data-locating', '');
    if (group) group.open = true;
    const trail = entry.closest<HTMLDetailsElement>('.native-search-trail');
    if (trail) trail.open = true;
    followingLatest.current = false;
    if (!projectTimeline) setAwayFromLatest(true);
    entry.scrollIntoView({ block: 'center', behavior: 'instant' });
    locatedScrollTop.current = entry.closest<HTMLElement>('.session-scroll')?.scrollTop ?? null;
    entry.focus({ preventScroll: true });
    historyDisclosure?.removeAttribute('data-locating');
    return true;
  }
  useEffect(() => {
    if (!locationRequest || focusedRequest.current === locationRequest) return;
    if (focusEntry(locatedEntryId)) focusedRequest.current = locationRequest;
  }, [locationRequest, locatedEntryId, entries]);
  const groups: ConversationEntry[][] = [];
  for (const entry of ordered) {
    const previous = groups.at(-1);
    if (previous && continuesExecution(previous.at(-1), entry)) previous.push(entry);
    else groups.push([entry]);
  }
  const nextGroupKeys = new Map<string, string>();
  const usedGroupKeys = new Set<string>();
  let nextGroupId = executionGroupKeys.current.nextId;
  useLayoutEffect(() => {
    executionGroupKeys.current = { entries: nextGroupKeys, nextId: nextGroupId };
  });
  const trails = projectTimeline ? undefined : searchTrails(ordered);
  function renderEntry(entry: ConversationEntry, inSearchTrail = false) {
      const node = nodes.find(n => n.id === entry.nodeId);
      const message = messages.find(message => message.message_id === entry.messageId);
      const source = entry.source?.kind === 'node' ? entry.source.name ?? nodes.find(n => n.id === entry.source?.nodeId)?.name ?? '其他节点' : entry.source?.kind === 'user' ? '用户' : entry.source?.kind === 'system' ? '系统续接' : '原生输入（来源未知）';
      const author = entry.source?.name ?? (entry.source?.kind === 'unknown' ? '来源未知' : node?.name ?? entry.nodeId);
      const label = message ? `${message.fromName} → ${message.toName}` : entry.direction === 'input' ? `${source} → ${node?.name ?? entry.nodeId}` : projectTimeline && author !== node?.name ? `${node?.name ?? entry.nodeId} · ${author}` : author;
      const delivery = message && tasks.find(task => task.id === (entry.direction === 'input' ? entry.taskId : message.target_task_id));
      const resources = entryResources(entry, projectRoot);
      const hasTime = Number.isFinite(Date.parse(entry.createdAt));
      const time = <time dateTime={hasTime ? entry.createdAt : undefined}>{hasTime ? new Date(entry.createdAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '原生历史未提供时间'}</time>;
      const item: any = entry.rawItem ?? entry.content, type = entry.direction === 'input' ? undefined : item?.type;
      const thinking = type === 'reasoning';
      const parts: string[] = thinking ? [item.summary, item.content].find(value => Array.isArray(value) && value.some(part => typeof part === 'string' && part))?.filter((part: unknown) => typeof part === 'string' && part) ?? (entry.text ? [entry.text] : []) : [];
      const task = tasks.find(task => task.id === entry.taskId);
      const active = isCurrentActivity(entry, task, entries);
      if ((type === 'agentMessage' && !entry.text && !resources.length) || (thinking && !parts.length && !active)) return null;
      const web = type === 'webSearch'
        ? readWebSearch(item, resources) ?? (inSearchTrail ? { action: '检索', queries: [], sources: [], results: [] } : null)
        : null;
      const otherResources = web ? resources.filter(resource => !resource.url) : resources;
      const toolName = web ? `检索记录 · ${web.action}` : type === 'commandExecution' ? item.command : type === 'mcpToolCall' ? `${item.server} / ${item.tool}` : type === 'dynamicToolCall' ? item.tool : type === 'fileChange' ? '文件修改' : type === 'plan' ? '计划' : type;
      const failed = isFailedExecution(entry);
      const observedError = failed ? recordError(item?.error) : undefined;
      const searchError = failed && web && !entry.text.trimStart().startsWith('{') ? recordError(entry.text) : undefined;
      const reason = observedError ?? searchError;
      const toolStatus = active ? '运行中' : failed ? '失败' : isExecutingEvent(entry) ? '结果未确认'
        : entry.status && (finishedEventLabels[entry.status] ?? entry.status);
      const toolState = active && !projectTimeline ? 'active' : failed ? 'failed' : undefined;
      const historicalTool = projectTimeline && !isExecutingEvent(entry);
      const planSteps = type === 'plan' ? readPlanSteps(item.plan) : null;
      const livePlan = !projectTimeline && active;
      const original = planSteps && hasExecutionScope(entry) ? ordered.find(candidate => candidate.direction === 'input' && sameExecution(candidate, entry)) : undefined;
      const currentTurn = isCurrentTurn(entry, task);
      const liveRecord = entry.direction === 'event' && !entry.fromHistory && (currentTurn || active);
      const reveal = liveRecord && arrivals.has(entry.id);
      if (inSearchTrail && web) return <article className="native-search-row" tabIndex={-1} data-entry-id={entry.id} data-node-id={entry.nodeId}
          data-native-type="webSearch" data-tool-state={toolState}
          data-located={locatedEntryId === entry.id ? '' : undefined} data-search-live={liveRecord ? '' : undefined}>
        <header><strong>{web.action}</strong>{toolStatus && <span className="native-status">{toolStatus}</span>}{time}</header>
        <WebSearchDetails search={web} trail onOpen={url => onOpen(entry.nodeId, { url })} />
        {reason && <p className="execution-record-error">{reason}</p>}
        {otherResources.map((resource, index) => <button key={index} type="button" className="text-button" onClick={() => onOpen(entry.nodeId, resource)}>{resource.label}</button>)}
        <details><summary>原始记录</summary><pre className="result-json">{JSON.stringify(item, null, 2)}</pre></details>
      </article>;
      const handoff = !!message || entry.direction === 'input' && entry.source?.kind === 'node';
      const collaborationSend = projectTimeline && !!entry.sentMessage;
      const sentMessageId = projectTimeline && entry.direction === 'input' && handoff ? entry.messageId : undefined;
      const originalMessageId = sentMessageId ?? entry.replyTo;
      const earlierReplyId = entry.replyTo !== originalMessageId ? entry.replyTo : undefined;
      const externalSource = entry.source?.kind === 'user' || entry.source?.kind === 'system';
      const explicitSourceId = entry.source?.kind === 'node' ? entry.source.nodeId : undefined;
      const sessionSourceId = entry.direction !== 'input' && !externalSource ? entry.nodeId : undefined;
      const identityNodeId = message?.fromNodeId ?? explicitSourceId ?? sessionSourceId;
      const identityName = message?.fromName ?? (entry.direction === 'input' ? source : entry.source?.name ?? node?.name ?? author);
      const sourceIdentifier = projectTimeline ? nodeSourceIdentifier(nodes, identityNodeId, identityName) : undefined;
      const sourceNode = projectTimeline ? nodes.find(candidate => candidate.id === identityNodeId) : undefined;
      const sourceNameInLabel = !message && entry.direction !== 'input' && identityNodeId === entry.nodeId
        ? node?.name : identityName;
      const removedSource = sourceNode?.archived && sourceNameInLabel !== sourceNode.name;
      const taskTitle = task?.instruction?.split('\n').find(line => line.trim())?.trim();
      const relatedTask = message ? tasks.find(task => task.id === message.target_task_id) : task;
      const relatedId = relatedTask?.workContext?.primary_issue_id ?? relatedTask?.workContext?.primary_todo_id;
      const navigableMessage = projectTimeline && (entry.direction !== 'event' || collaborationSend);
      const canReturn = navigableMessage && !!onReturnToNode && node && !node.archived;
      const relatedWork = navigableMessage && relatedId
        ? navigation?.items.find(item => item.id === relatedId && item.kind !== 'document' && !item.deletedAt) : undefined;
      return <article className={`chat-entry chat-${entry.direction}${thinking ? ' chat-reasoning' : ''}${locatedEntryId === entry.id ? ' is-located' : ''}`} key={entry.id} tabIndex={-1} data-entry-id={entry.id} data-node-id={entry.nodeId} data-message-id={entry.messageId} data-native-type={type} data-native-phase={type === 'agentMessage' ? item.phase : undefined} data-user-message={entry.direction === 'input' && entry.source?.kind === 'user' ? '' : undefined} data-record-enter={reveal && !planSteps ? '' : undefined}>
        {projectTimeline && <NodeAvatar className="timeline-identity" name={identityName} nodeId={identityNodeId} accent={entry.source?.kind === 'user'} />}
        <div className="feed-meta"><strong>{label}{entry.status === 'steered' && ' · 已引导当前轮'}</strong>
          {removedSource && <span>来源已移除</span>}
          {sourceIdentifier && <span className="node-source-id">{sourceIdentifier}</span>}
          {projectTimeline ? handoff && <span>{entry.direction === 'input' ? '接收' : '发送'}</span>
            : onCopy && entry.direction !== 'event' && entry.text.trim() ? <div className="chat-message-meta">
              {time}
              <button type="button" className="icon-button chat-copy-button" aria-label="复制消息" title="复制消息"
                onClick={event => onCopy(entry.id, entry.text, event.currentTarget)}><PixelIcon name="copy" /></button>
            </div> : time}
        </div>
        <div className="chat-bubble">
          {collaborationSend ? null : thinking ? <details className="native-reasoning" open={active}><summary>{active ? '正在思考' : '思考'}</summary>{parts.map((text, index) => <ProjectMarkdown key={index} text={text} historical />)}</details>
            : planSteps ? <ConversationPlan steps={planSteps} receipts={entry.planStepReceipts} explanation={item.explanation} raw={item} live={livePlan}
                animate={animateLive && !entry.fromHistory} reveal={reveal} locateLabel={entry.taskId ? '定位原任务' : '定位原消息'}
                onLocate={original ? () => { focusEntry(original.id); } : undefined} />
              : type === 'plan' && typeof item.text === 'string' ? <ProjectMarkdown text={item.text} historical />
              : entry.direction === 'event' ? <details className={`native-tool${historicalTool ? ' workspace-disclosure' : ''}`} data-tool-state={toolState}
                open={projectTimeline ? openHistoryTools.current.has(entry.id) : undefined}
                onToggle={projectTimeline ? event => {
                  if (event.target !== event.currentTarget) return;
                  if (event.currentTarget.open) openHistoryTools.current.add(entry.id);
                  else openHistoryTools.current.delete(entry.id);
                } : undefined}>
                <summary aria-label={`执行记录 · ${toolName ?? '活动'}${toolStatus ? ` · ${toolStatus}` : ''}`}
                  onKeyDown={historicalTool ? toggleDisclosureWithSpace : undefined}>
                  <span className={projectTimeline ? 'native-tool-caption' : undefined}>
                    {projectTimeline ? <span className="native-tool-title" title={toolName}>{toolName ?? '活动'}</span> : toolName ?? '活动'}
                    {toolStatus && <span className="native-status">{toolStatus}</span>}
                  </span>
                  {historicalTool && <Icon name="chevron" size={14} />}
                </summary>
                {web && (web.queries.length > 0 || web.sources.length > 0) && <WebSearchDetails search={web} onOpen={url => onOpen(entry.nodeId, { url })} />}
                {!web && entry.text && entry.text.trim() !== reason && <pre className="native-output">{entry.text}</pre>}
                <details><summary>原始记录</summary><pre className="result-json">{JSON.stringify(entry.rawItem ?? entry.content, null, 2)}</pre></details>
              </details>
              : entry.text && (entry.direction === 'output' || entry.text.includes('mixcat://') ? <ProjectMarkdown text={entry.text} historical /> : <p>{entry.text}</p>)}
          {entry.direction === 'event' && reason && <p className="execution-record-error">{reason}</p>}
          {entry.sentMessage && <div className="sent-message-body">{!collaborationSend && <strong>发送正文</strong>}{typeof entry.sentMessage.content === 'string' && entry.sentMessage.content.includes('mixcat://') ? <ProjectMarkdown text={entry.sentMessage.content} historical /> : <p>{typeof entry.sentMessage.content === 'string' ? entry.sentMessage.content : JSON.stringify(entry.sentMessage.content, null, 2)}</p>}</div>}
          {message && <p className="message-delivery">协作消息 · {delivery ? `投递 · ${deliveryLabels[delivery.status] ?? delivery.status}` : '投递任务记录缺失'}</p>}
          {!projectTimeline && entry.replyTo && <div className="reply-reference">{onLocateMessage ? <button className="text-button" data-reply-to={entry.replyTo} onClick={() => onLocateMessage(entry.replyTo!)}>查看原消息</button> : <span>回复消息：{entry.replyTo}</span>}</div>}
          {otherResources.length > 0 && <div className="resource-actions">{otherResources.map((resource, i) => projectTimeline
            ? <LinkAction key={i} icon={resource.url ? 'external' : 'arrow'} onClick={() => onOpen(entry.nodeId, resource)}>{resource.label}</LinkAction>
            : <button key={i} className="text-button" onClick={() => onOpen(entry.nodeId, resource)}>{resource.label}</button>)}</div>}
          {entry.direction === 'input' && !entry.text && !otherResources.length && <p>已发送内容</p>}
        </div>
        {projectTimeline && <footer className="timeline-footer">
          <div className="timeline-facts">{time}{taskTitle && taskTitle !== entry.text.trim() && <span title={taskTitle}>任务 · {taskTitle}</span>}</div>
          {(originalMessageId && onLocateMessage || relatedWork || canReturn) && <div className="timeline-actions">
            {originalMessageId && onLocateMessage && <LinkAction icon="back" data-reply-to={originalMessageId} onClick={() => onLocateMessage(originalMessageId)}>定位原消息</LinkAction>}
            {earlierReplyId && onLocateMessage && <LinkAction icon="back" data-reply-to={earlierReplyId} onClick={() => onLocateMessage(earlierReplyId)}>查看被回复消息</LinkAction>}
            {relatedWork && navigation && <LinkAction title={`${itemNumber(relatedWork)} ${relatedWork.title}`} onClick={event => navigation.open({ projectId: navigation.projectId, kind: relatedWork.kind, id: relatedWork.id }, { trigger: event.currentTarget })}>打开工作项</LinkAction>}
            {canReturn && <LinkAction title={`回到 ${node.name} 的会话`} onClick={() => onReturnToNode?.(node.id)}>回到节点会话</LinkAction>}
          </div>}
          {originalMessageId && !onLocateMessage && <p className="timeline-facts">回复消息 {originalMessageId}</p>}
          {collaborationSend && <details className="timeline-raw"><summary>原始记录</summary><pre className="result-json">{JSON.stringify(entry.rawItem ?? entry.content, null, 2)}</pre></details>}
        </footer>}
      </article>;
  }
  return <><div key={selectedNodeId} ref={feed} className={`conversation-feed chat-history ${projectTimeline ? 'project-timeline' : 'node-chat-history'}`} aria-label={projectTimeline ? '项目会话历史' : '节点聊天记录'}>
    {!ordered.length && <div className="panel-empty"><h3>{projectTimeline ? '暂无会话记录' : '开始这个会话'}</h3>{!projectTimeline && <p>发送文字或附件，输入与回复会保存在该节点的历史中。</p>}</div>}
    {groups.map(group => {
      const first = group[0];
      const visibleEntries: ConversationEntry[] = [];
      const rows = group.map(entry => {
        const trail = trails?.get(entry.id);
        if (!trail) {
          const row = renderEntry(entry);
          if (row) visibleEntries.push(entry);
          return row;
        }
        if (trail.entries[0] !== entry) return null;
        visibleEntries.push(...trail.entries);
        return <WebSearchTrail key={`search:${trail.key}`} entries={trail.entries} animate={animateLive} render={record => renderEntry(record, true)} />;
      }).filter(Boolean);
      if (!rows.length) return null;
      if (!hasExecutionScope(first)) return rows;
      const task = tasks.find(task => task.id === first.taskId);
      const active = visibleEntries.some(entry => isCurrentActivity(entry, task, entries));
      const state = visibleEntries.some(isFailedExecution) ? 'failed' : active ? 'active' : undefined;
      const historical = projectTimeline && visibleEntries.every(entry => !isExecutingEvent(entry) && !isCurrentTurn(entry, task));
      const title = task?.instruction?.split('\n')[0].trim();
      // Keep an existing disclosure mounted as live or saved records arrive.
      const previous = visibleEntries.map(entry => executionGroupKeys.current.entries.get(entry.id))
        .find(key => key !== undefined && !usedGroupKeys.has(key));
      const groupKey = previous ?? `execution-group:${nextGroupId++}`;
      usedGroupKeys.add(groupKey);
      for (const entry of visibleEntries) nextGroupKeys.set(entry.id, groupKey);
      return <ExecutionRecordGroup key={groupKey} state={state} title={title} historical={historical} count={visibleEntries.length}>{rows}</ExecutionRecordGroup>;
    })}
    {tasks.filter(task => (task.status === 'failed' || task.status === 'needs_reconciliation' && task.steering !== 'sending') && entries.some(entry => entry.taskId === task.id)).map(task => (
      <div className="inline-warning" key={task.id}>
        <strong>{nodes.find(node => node.id === task.nodeId)?.name} · {task.status === 'needs_reconciliation' ? '状态待核对'
          : projectTimeline ? '执行未完成' : <span className="status-chip" data-status="failed">失败</span>}</strong>
        <p>{task.error}</p>
        {onRetry && <button className="text-button" onClick={() => onRetry(task)}>核对后重试</button>}
      </div>
    ))}
  </div>{!projectTimeline && awayFromLatest && jumpTarget && createPortal(<button ref={jumpButton} type="button" className="session-jump-latest" aria-label="回到最新" onClick={() => {
    const viewport = feed.current?.closest<HTMLElement>('.session-scroll');
    if (!viewport) return;
    locatedScrollTop.current = null;
    followingLatest.current = true;
    setAwayFromLatest(false);
    viewport.scrollTop = viewport.scrollHeight;
    viewport.focus({ preventScroll: true });
  }}><PixelIcon name="arrow-down" />回到最新</button>, jumpTarget)}</>;
}
