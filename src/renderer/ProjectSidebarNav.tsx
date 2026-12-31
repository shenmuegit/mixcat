import { useMemo, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react';
import { itemNumber, type ItemSummary } from '../shared/project-items';
import type { ProjectSnapshot, ProjectSummary, SessionView } from '../shared/types';
import { pendingReviewItems } from './HumanReviews';
import { Icon } from './Icon';
import { PixelNodeStatus } from './PixelNodeStatus';
import { itemStatuses } from './ProjectMarkdown';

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
  onBackToProjects(): void;
  onSwitchProject(projectId: string): void;
  onOpenProjectMenu(event: ProjectSidebarMenuEvent): void;
  onNavigate(route: ProjectRoute): void;
  onCreateChatSession(): void;
  onCreateRootIssue(): void;
}

export function ProjectSidebarNav({
  projects,
  snapshot,
  items,
  documentWarnings = [],
  route,
  busy,
  menuOpen,
  onBackToProjects,
  onSwitchProject,
  onOpenProjectMenu,
  onNavigate,
  onCreateChatSession,
  onCreateRootIssue,
}: ProjectSidebarNavProps) {
  const { project } = snapshot;
  const [showEnded, setShowEnded] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());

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
                <li key={session.id}>
                  <button
                    type="button"
                    data-sidebar-session-id={session.id}
                    className={active ? 'active' : ''}
                    aria-current={active ? 'page' : undefined}
                    title={session.name}
                    onClick={() => onNavigate({ kind: 'chat', sessionId: session.id })}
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
    </div>
  );
}
