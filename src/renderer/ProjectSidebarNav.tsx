import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { itemNumber, type ItemSummary } from '../shared/project-items';
import type { ProjectSnapshot, ProjectSummary, SessionView } from '../shared/types';
import { moveMenuFocus, useActionMenuPosition, type MenuLocation } from './action-menu';
import { Dialog } from './Dialog';
import type { Execute } from './execute-command';
import { pendingReviewItems } from './HumanReviews';
import { Icon } from './Icon';
import { PixelNodeStatus } from './PixelNodeStatus';
import { itemStatuses } from './ProjectMarkdown';
import { sessionHasActiveWork } from './SessionSettings';

export type ProjectRoute =
  | { kind: 'comfy' }
  | { kind: 'issues' }
  | { kind: 'documents' }
  | { kind: 'chat'; sessionId: string }
  | { kind: 'issue-session'; issueId: string };

export type ProjectSidebarMenuEvent = ReactMouseEvent<HTMLButtonElement> | ReactKeyboardEvent<HTMLButtonElement>;

export function defaultProjectRoute(snapshot: ProjectSnapshot): ProjectRoute {
  if (snapshot.project.template === 'comfyui') return { kind: 'comfy' };
  const defaultChat = snapshot.sessions.find(session => session.kind === 'chat' && session.name === '默认会话')
    ?? snapshot.sessions.find(session => session.kind === 'chat');
  return { kind: 'chat', sessionId: defaultChat?.id ?? '' };
}

export function normalizeProjectRoute(route: ProjectRoute, snapshot: ProjectSnapshot): ProjectRoute {
  if (route.kind === 'comfy' && snapshot.project.template !== 'comfyui') return defaultProjectRoute(snapshot);
  if (route.kind === 'chat') {
    if (route.sessionId && snapshot.sessions.some(session => session.kind === 'chat' && session.id === route.sessionId)) {
      return route;
    }
    return defaultProjectRoute(snapshot);
  }
  return route;
}

export function nextChatSessionName(sessions: readonly SessionView[]): string {
  const existing = new Set(sessions.filter(session => session.kind === 'chat').map(session => session.name.trim()));
  let index = 1;
  while (existing.has(`临时会话 ${index}`)) index++;
  return `临时会话 ${index}`;
}

export function sessionAttentionCount(
  sessionId: string,
  snapshot: Pick<ProjectSnapshot, 'humanReviews' | 'requests'>,
): number {
  const reviews = pendingReviewItems(snapshot.humanReviews ?? [], sessionId).length;
  const requests = (snapshot.requests ?? []).filter(request => request.sessionId === sessionId).length;
  return reviews + requests;
}

const compareIssueOrder = (a: ItemSummary, b: ItemSummary) => (a.position ?? 0) - (b.position ?? 0) || a.number - b.number;
const isEndedStatus = (status: ItemSummary['status']) => status === 'done' || status === 'canceled';

interface SidebarIssueTreeNode {
  issue: ItemSummary;
  depth: number;
  hasChildren: boolean;
  expanded: boolean;
}

export interface ProjectSidebarNavProps {
  projects: readonly ProjectSummary[];
  snapshot: ProjectSnapshot;
  items: readonly ItemSummary[];
  documentWarnings?: readonly string[];
  route: ProjectRoute;
  busy: boolean;
  menuOpen: boolean;
  execute?: Execute;
  onBackToProjects(): void;
  onSwitchProject(projectId: string): void;
  onOpenProjectMenu(event: ProjectSidebarMenuEvent): void;
  onNavigate(route: ProjectRoute): void;
  onCreateChatSession(): void;
  onCreateRootIssue(): void;
  onChatSessionDeleted?(sessionId: string): void;
  onOverlayChange?(open: boolean): void;
}

const ACTIVE_SESSION_REASON = '会话正在运行或仍有待处理任务、核对事项，请先停止或处理后再操作。';

export function ProjectSidebarNav({
  projects,
  snapshot,
  items,
  documentWarnings = [],
  route,
  busy,
  menuOpen,
  execute,
  onBackToProjects,
  onSwitchProject,
  onOpenProjectMenu,
  onNavigate,
  onCreateChatSession,
  onCreateRootIssue,
  onChatSessionDeleted,
  onOverlayChange,
}: ProjectSidebarNavProps) {
  const { project } = snapshot;
  const [showEnded, setShowEnded] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [chatMenu, setChatMenu] = useState<(MenuLocation & { sessionId: string }) | null>(null);
  const [chatAction, setChatAction] = useState<{ sessionId: string; type: 'rename' | 'delete' } | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [submittingAction, setSubmittingAction] = useState(false);
  const chatMenuRef = useRef<HTMLDivElement>(null);
  const chatMenuTrigger = useRef<HTMLButtonElement | null>(null);
  useActionMenuPosition(chatMenuRef, chatMenu);

  const chatSessions = useMemo(
    () => snapshot.sessions.filter(session => session.kind === 'chat'),
    [snapshot.sessions],
  );
  const issueSessionsByIssueId = useMemo(() => {
    const map = new Map<string, SessionView>();
    for (const session of snapshot.sessions) {
      if (session.kind === 'issue' && session.primaryIssueId) map.set(session.primaryIssueId, session);
    }
    return map;
  }, [snapshot.sessions]);

  const unarchivedIssues = useMemo(
    () => items.filter(item => item.kind === 'issue' && !item.archived),
    [items],
  );
  const unfinishedIssueCount = useMemo(
    () => unarchivedIssues.filter(item => !isEndedStatus(item.status)).length,
    [unarchivedIssues],
  );
  const endedIssueCount = unarchivedIssues.length - unfinishedIssueCount;
  const activeDocumentCount = useMemo(
    () => items.filter(item => item.kind === 'document' && !item.archived && !item.deletedAt).length,
    [items],
  );

  const visibleIssues = useMemo(() => {
    if (showEnded) return unarchivedIssues;
    const byId = new Map(unarchivedIssues.map(item => [item.id, item]));
    const active = unarchivedIssues.filter(item => !isEndedStatus(item.status));
    const includedIds = new Set(active.map(item => item.id));
    for (const item of active) {
      let parentId = item.parentId;
      const seen = new Set([item.id]);
      while (parentId && !seen.has(parentId)) {
        seen.add(parentId);
        const parent = byId.get(parentId);
        if (!parent) break;
        includedIds.add(parent.id);
        parentId = parent.parentId;
      }
    }
    return unarchivedIssues.filter(item => includedIds.has(item.id));
  }, [unarchivedIssues, showEnded]);

  const treeRows = useMemo<SidebarIssueTreeNode[]>(() => {
    const visibleIds = new Set(visibleIssues.map(item => item.id));
    const build = (parentId: string | null, depth: number, seen: Set<string>): SidebarIssueTreeNode[] => {
      const level = visibleIssues
        .filter(item => (item.parentId ?? null) === parentId || (depth === 0 && !visibleIds.has(item.parentId ?? '')))
        .sort(compareIssueOrder);
      const out: SidebarIssueTreeNode[] = [];
      for (const issue of level) {
        if (seen.has(issue.id)) continue;
        const nextSeen = new Set(seen).add(issue.id);
        const hasChildren = visibleIssues.some(child => child.parentId === issue.id);
        const expanded = hasChildren && !collapsed.has(issue.id);
        out.push({ issue, depth, hasChildren, expanded });
        if (expanded) out.push(...build(issue.id, depth + 1, nextSeen));
      }
      return out;
    };
    return build(null, 0, new Set());
  }, [visibleIssues, collapsed]);

  function toggleIssueNode(id: string) {
    setCollapsed(current => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const isSessionBusy = (session: SessionView | undefined) => (
    !!session && sessionHasActiveWork(session, snapshot.tasks, snapshot.humanReviews ?? [], snapshot.requests ?? [])
  );

  useEffect(() => {
    setChatMenu(null);
    setChatAction(null);
  }, [project.id]);

  useEffect(() => {
    if (chatAction && !chatSessions.some(session => session.id === chatAction.sessionId)) {
      setChatAction(null);
    }
  }, [chatAction, chatSessions]);

  useEffect(() => {
    onOverlayChange?.(!!chatMenu || !!chatAction);
  }, [chatMenu, chatAction, onOverlayChange]);

  useEffect(() => () => { onOverlayChange?.(false); }, [onOverlayChange]);

  useEffect(() => {
    const menu = chatMenuRef.current;
    if (!chatMenu || !menu || typeof document === 'undefined') return;
    (menu.querySelector<HTMLButtonElement>('button:not(:disabled)') ?? menu).focus({ preventScroll: true });
    const close = (event: PointerEvent) => {
      const target = event.target as Node;
      const trigger = chatMenuTrigger.current;
      const onToggleTrigger = !!trigger
        && typeof trigger.matches === 'function'
        && trigger.matches('.sidebar-chat-more')
        && typeof trigger.contains === 'function'
        && trigger.contains(target);
      if (!menu.contains(target) && !onToggleTrigger) setChatMenu(null);
    };
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || !menu.contains(document.activeElement)) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        setChatMenu(null);
        chatMenuTrigger.current?.focus({ preventScroll: true });
      } else if (event.key === 'Tab') setChatMenu(null);
      else moveMenuFocus(event, menu);
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', key);
    };
  }, [chatMenu]);

  function openChatMenu(event: ProjectSidebarMenuEvent, sessionId: string) {
    event.preventDefault();
    event.stopPropagation();
    if (busy || !execute) return;
    const button = event.currentTarget;
    const rect = button.getBoundingClientRect();
    if (event.type === 'click' && chatMenu?.sessionId === sessionId && chatMenuTrigger.current === button) {
      setChatMenu(null);
      return;
    }
    chatMenuTrigger.current = button;
    if (event.type === 'click') setChatMenu({ sessionId, x: rect.right, y: rect.bottom + 4, anchor: button, alignEnd: true });
    else if ('clientX' in event && event.type === 'contextmenu' && (event.clientX || event.clientY)) {
      setChatMenu({ sessionId, x: event.clientX, y: event.clientY });
    } else setChatMenu({ sessionId, x: rect.left, y: rect.bottom + 4, anchor: button });
  }

  function closeChatAction() {
    setChatAction(null);
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => chatMenuTrigger.current?.focus({ preventScroll: true }));
    }
  }

  const menuTargetSession = chatMenu ? chatSessions.find(session => session.id === chatMenu.sessionId) : undefined;
  const menuSessionBusy = isSessionBusy(menuTargetSession);
  const actionSession = chatAction ? chatSessions.find(session => session.id === chatAction.sessionId) : undefined;
  const actionSessionBusy = isSessionBusy(actionSession);

  async function submitChatRename(event: FormEvent) {
    event.preventDefault();
    const trimmed = renameValue.trim();
    if (!execute || !actionSession || submittingAction || actionSessionBusy || !trimmed) return;
    if (trimmed === actionSession.name) {
      closeChatAction();
      return;
    }
    setSubmittingAction(true);
    try {
      const reply = await execute({
        type: 'save_session',
        projectId: project.id,
        session: { id: actionSession.id, revision: actionSession.revision, name: trimmed },
      });
      if (reply) closeChatAction();
    } finally {
      setSubmittingAction(false);
    }
  }

  async function confirmChatDelete() {
    if (!execute || !actionSession || submittingAction || actionSessionBusy) return;
    const targetId = actionSession.id;
    setSubmittingAction(true);
    try {
      const reply = await execute({ type: 'delete_session', projectId: project.id, sessionId: targetId });
      if (reply) {
        setChatAction(null);
        onChatSessionDeleted?.(targetId);
      }
    } finally {
      setSubmittingAction(false);
    }
  }

  return (
    <div className="project-sidebar-nav" data-project-id={project.id}>
      <div className="project-sidebar-header">
        <button
          type="button"
          className="project-sidebar-back text-button"
          aria-label="返回全部项目"
          disabled={busy}
          onClick={onBackToProjects}
        >
          <Icon name="back" size={14} />
          <span>返回全部项目</span>
        </button>
        <div className="project-sidebar-switcher-row">
          <div className="project-quick-switcher-wrap">
            <select
              className="project-quick-switcher"
              aria-label="切换项目"
              title={project.name}
              value={project.id}
              disabled={busy}
              onChange={event => {
                if (event.target.value && event.target.value !== project.id) onSwitchProject(event.target.value);
              }}
            >
              {(projects.some(item => item.id === project.id) ? projects : [project, ...projects]).map(item => (
                <option key={item.id} value={item.id}>{item.name}</option>
              ))}
            </select>
            <Icon name="chevronDown" size={14} />
          </div>
          <button
            type="button"
            className="icon-button project-sidebar-more"
            aria-label={`更多项目操作 · ${project.name}`}
            title="更多项目操作"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-controls={menuOpen ? 'project-operations-menu' : undefined}
            disabled={busy}
            onClick={onOpenProjectMenu}
            onContextMenu={onOpenProjectMenu}
          >
            <Icon name="more" size={16} />
          </button>
        </div>
      </div>

      <ul className="workspace-list project-overview-nav" aria-label="项目总览导航">
        {project.template === 'comfyui' && (
          <li>
            <button
              type="button"
              className={route.kind === 'comfy' ? 'active' : ''}
              aria-current={route.kind === 'comfy' ? 'page' : undefined}
              aria-label="🎨 ComfyUI 画布"
              onClick={() => onNavigate({ kind: 'comfy' })}
            >
              <span aria-hidden="true">🎨</span>
              <span className="sidebar-nav-label">ComfyUI 画布</span>
            </button>
          </li>
        )}
        <li>
          <button
            type="button"
            className={route.kind === 'issues' ? 'active' : ''}
            aria-current={route.kind === 'issues' ? 'page' : undefined}
            aria-label="📋 Issue 总表"
            onClick={() => onNavigate({ kind: 'issues' })}
          >
            <span aria-hidden="true">📋</span>
            <span className="sidebar-nav-label">Issue 总表</span>
            <span className="sidebar-nav-count" aria-label={`未完成 ${unfinishedIssueCount}`}>{unfinishedIssueCount}</span>
          </button>
        </li>
        <li>
          <button
            type="button"
            className={route.kind === 'documents' ? 'active' : ''}
            aria-current={route.kind === 'documents' ? 'page' : undefined}
            aria-label="📄 文档库"
            onClick={() => onNavigate({ kind: 'documents' })}
          >
            <span aria-hidden="true">📄</span>
            <span className="sidebar-nav-label">文档库</span>
            {documentWarnings.length > 0 && (
              <span
                className="sidebar-warning-badge"
                role="img"
                aria-label={`文档提示 ${documentWarnings.length}`}
                title={`有 ${documentWarnings.length} 条文档提示`}
              >!</span>
            )}
            <span className="sidebar-nav-count" aria-label={`文档 ${activeDocumentCount}`}>{activeDocumentCount}</span>
          </button>
        </li>
      </ul>

      <section className="project-sidebar-section" aria-label="临时会话">
        <header className="project-sidebar-section-header">
          <span className="project-sidebar-section-title"><span aria-hidden="true">💬</span> 临时会话</span>
          <button
            type="button"
            className="icon-button sidebar-section-add"
            aria-label="新建临时会话"
            title="新建临时会话"
            disabled={busy}
            onClick={onCreateChatSession}
          >
            <span aria-hidden="true">＋</span>
            <span className="visually-hidden"> 新建临时会话</span>
          </button>
        </header>
        {chatSessions.length > 0 ? (
          <ul className="workspace-list project-chat-list" aria-label="临时会话列表">
            {chatSessions.map(session => {
              const active = route.kind === 'chat' && route.sessionId === session.id;
              const attention = sessionAttentionCount(session.id, snapshot);
              return (
                <li key={session.id} className="sidebar-chat-item">
                  <button
                    type="button"
                    data-sidebar-session-id={session.id}
                    className={`sidebar-chat-entry${active ? ' active' : ''}`}
                    aria-current={active ? 'page' : undefined}
                    aria-keyshortcuts="Shift+F10"
                    title={session.name}
                    onClick={() => onNavigate({ kind: 'chat', sessionId: session.id })}
                    onContextMenu={event => openChatMenu(event, session.id)}
                    onKeyDown={event => {
                      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                        openChatMenu(event, session.id);
                      }
                    }}
                  >
                    <PixelNodeStatus value={session.status} />
                    <span className="sidebar-nav-label">{session.name}</span>
                    {attention > 0 && (
                      <span
                        className="sidebar-attention-flag"
                        title={`待核对或待回应 ${attention}`}
                        aria-label={`待核对或待回应 ${attention}`}
                      >
                        ⚑{attention > 1 ? <small>{attention}</small> : null}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    className="icon-button sidebar-chat-more"
                    data-sidebar-session-more={session.id}
                    aria-label={`更多会话操作 · ${session.name}`}
                    title="更多会话操作"
                    aria-haspopup="menu"
                    aria-expanded={chatMenu?.sessionId === session.id}
                    aria-controls={chatMenu?.sessionId === session.id ? 'chat-session-operations-menu' : undefined}
                    disabled={busy || !execute}
                    onClick={event => openChatMenu(event, session.id)}
                    onContextMenu={event => openChatMenu(event, session.id)}
                  >
                    <Icon name="more" size={14} />
                  </button>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="sidebar-empty">暂无临时会话</p>
        )}
      </section>

      <section className="project-sidebar-section project-sidebar-issues" aria-label="Issue 任务树">
        <header className="project-sidebar-section-header">
          <span className="project-sidebar-section-title"><span aria-hidden="true">📋</span> Issue 任务树</span>
          <div className="project-sidebar-section-tools">
            <button
              type="button"
              className={`text-button sidebar-ended-toggle${showEnded ? ' active' : ''}`}
              aria-pressed={showEnded}
              title={endedIssueCount > 0 ? `已结束 ${endedIssueCount} 项` : '切换是否显示已完成和已取消 Issue'}
              onClick={() => setShowEnded(value => !value)}
            >
              显示已结束
            </button>
            <button
              type="button"
              className="icon-button sidebar-section-add"
              aria-label="新建根级 Issue"
              title="新建根级 Issue"
              disabled={busy}
              onClick={onCreateRootIssue}
            >
              <span aria-hidden="true">＋</span>
              <span className="visually-hidden"> 新建根级 Issue</span>
            </button>
          </div>
        </header>
        {treeRows.length > 0 ? (
          <ul className="workspace-list project-issue-tree" aria-label="Issue 任务树列表">
            {treeRows.map(({ issue, depth, hasChildren, expanded }) => {
              const code = itemNumber(issue);
              const active = route.kind === 'issue-session' && route.issueId === issue.id;
              const boundSession = issueSessionsByIssueId.get(issue.id);
              const attention = boundSession ? sessionAttentionCount(boundSession.id, snapshot) : 0;
              return (
                <li
                  key={issue.id}
                  className="sidebar-issue-tree-item"
                  style={{ '--sidebar-issue-indent': `${Math.min(depth, 6) * 12}px` } as CSSProperties}
                >
                  {hasChildren ? (
                    <button
                      type="button"
                      className="sidebar-tree-chevron"
                      aria-label={`${expanded ? '折叠' : '展开'} ${code} ${issue.title}`}
                      aria-expanded={expanded}
                      onClick={() => toggleIssueNode(issue.id)}
                    >
                      <Icon name="chevron" size={12} />
                    </button>
                  ) : (
                    <span className="sidebar-tree-spacer" aria-hidden="true" />
                  )}
                  <button
                    type="button"
                    data-sidebar-issue-id={issue.id}
                    className={`sidebar-issue-entry${active ? ' active' : ''}${isEndedStatus(issue.status) ? ' is-ended' : ''}`}
                    aria-current={active ? 'page' : undefined}
                    title={`${code} ${issue.title} · ${itemStatuses[issue.status] ?? issue.status}`}
                    onClick={() => onNavigate({ kind: 'issue-session', issueId: issue.id })}
                  >
                    <span className="sidebar-issue-status-dot" data-status={issue.status} aria-hidden="true" />
                    <span className="sidebar-issue-code">{code}</span>
                    <span className="sidebar-nav-label">{issue.title}</span>
                    {boundSession && boundSession.status !== 'idle' && (
                      <PixelNodeStatus value={boundSession.status} />
                    )}
                    {attention > 0 && (
                      <span
                        className="sidebar-attention-flag"
                        title={`待核对或待回应 ${attention}`}
                        aria-label={`待核对或待回应 ${attention}`}
                      >
                        ⚑{attention > 1 ? <small>{attention}</small> : null}
                      </span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="sidebar-empty">
            {unarchivedIssues.length > 0 && !showEnded ? '当前无待推进 Issue' : '还没有 Issue'}
          </p>
        )}
      </section>

      {chatMenu && (
        <div
          id="chat-session-operations-menu"
          className="canvas-context-menu project-context-menu action-menu"
          role="menu"
          aria-label="临时会话操作"
          tabIndex={-1}
          ref={chatMenuRef}
        >
          <button
            type="button"
            role="menuitem"
            disabled={!menuTargetSession || menuSessionBusy || busy}
            title={menuSessionBusy ? ACTIVE_SESSION_REASON : undefined}
            onClick={() => {
              if (!menuTargetSession || menuSessionBusy) return;
              setRenameValue(menuTargetSession.name);
              setChatAction({ sessionId: menuTargetSession.id, type: 'rename' });
              setChatMenu(null);
            }}
          >
            <Icon name="note" size={16} />重命名会话
          </button>
          <button
            type="button"
            role="menuitem"
            className="danger-button"
            disabled={!menuTargetSession || menuSessionBusy || busy}
            title={menuSessionBusy ? ACTIVE_SESSION_REASON : undefined}
            onClick={() => {
              if (!menuTargetSession || menuSessionBusy) return;
              setChatAction({ sessionId: menuTargetSession.id, type: 'delete' });
              setChatMenu(null);
            }}
          >
            <Icon name="close" size={16} />删除空闲会话
          </button>
        </div>
      )}

      {chatAction?.type === 'rename' && actionSession && (
        <Dialog title="重命名会话" onClose={() => { if (!submittingAction) closeChatAction(); }}>
          <form className="form-stack" onSubmit={event => void submitChatRename(event)}>
            <label className="form-stack">
              <span>会话名称</span>
              <input
                autoFocus
                aria-label="会话名称"
                maxLength={80}
                required
                value={renameValue}
                disabled={submittingAction}
                onChange={event => setRenameValue(event.target.value)}
              />
            </label>
            {actionSessionBusy && <p className="inline-warning" role="status">{ACTIVE_SESSION_REASON}</p>}
            <div className="modal-actions">
              <button type="button" className="button secondary" disabled={submittingAction} onClick={closeChatAction}>
                取消
              </button>
              <button
                type="submit"
                className="button primary"
                disabled={!renameValue.trim() || submittingAction || busy || actionSessionBusy}
                title={actionSessionBusy ? ACTIVE_SESSION_REASON : undefined}
              >
                {submittingAction ? '保存中…' : '保存'}
              </button>
            </div>
          </form>
        </Dialog>
      )}

      {chatAction?.type === 'delete' && actionSession && (
        <Dialog title="删除空闲会话" onClose={() => { if (!submittingAction) closeChatAction(); }}>
          <div className="form-stack">
            <p>{`确认删除临时会话「${actionSession.name}」？该会话的消息与任务记录将被一并移除。`}</p>
            {actionSessionBusy && <p className="inline-warning" role="status">{ACTIVE_SESSION_REASON}</p>}
            <div className="modal-actions">
              <button type="button" className="button secondary" disabled={submittingAction} onClick={closeChatAction}>
                取消
              </button>
              <button
                type="button"
                className="button secondary danger-button"
                disabled={submittingAction || busy || actionSessionBusy}
                title={actionSessionBusy ? ACTIVE_SESSION_REASON : undefined}
                onClick={() => void confirmChatDelete()}
              >
                {submittingAction ? '删除中…' : '确认删除'}
              </button>
            </div>
          </div>
        </Dialog>
      )}
    </div>
  );
}
