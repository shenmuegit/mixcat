import { Icon, MixcatMark } from './Icon';
import { PixelIcon } from './PixelIcon';
import { AccountAccessCard } from './AccountAccessCard';
import { AgentRuntimeSettings } from './AgentRuntimeSettings';
import { EngineAutostartSettings } from './EngineAutostartSettings';
import { moveMenuFocus, useActionMenuPosition, type MenuLocation } from './action-menu';
import { commandMessage, type Execute, type ExecuteOptions } from './execute-command';
import { FeedWorkspace } from './FeedWorkspace';
import type { FeedCommand, FeedCommandResult, FeedSnapshot } from '../shared/feed';
import type { ItemSummary } from '../shared/project-items';
import { SnapshotReceiver } from '../shared/snapshots';
import { QuickCreateIssueDialog } from './IssueDetailPanel';
import { Notes } from './Notes';
import { PersonalTodos } from './PersonalTodos';
import { discardSessionCopyNotices, SessionCopyNotices, type SessionCopyNoticeRegistry } from './MessageCopyFeedback';
import { CreateProject, ProjectActionDialog, Projects, RailButton, type ProjectMenuEvent } from './ProjectHome';
import { SessionAttachmentContext, SessionAttachmentImports } from './session-attachment-imports';
import { ProjectWorkspace, confirmProjectNavigation, type ProjectWorkspaceHandle } from './ProjectWorkspace';
import {
  defaultProjectRoute,
  nextChatSessionName,
  normalizeProjectRoute,
  ProjectSidebarNav,
  type ProjectRoute,
} from './ProjectSidebarNav';
import type { ReviewAction } from './HumanReviews';
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { flushSync } from 'react-dom';
import type { AgentRuntimeState, AppCommand, AppReply, AppSnapshot, NativeAgentId, RuntimeStatus } from '../shared/types';
import { applyTheme, readTheme } from './theme';

const Canvases = lazy(async () => { await import('./canvas-assets'); return import('./Canvases'); });

function messageOf(error: unknown) { return error instanceof Error ? error.message : String(error); }

const appearanceThemes = [
  { value: 'light', label: '浅色', icon: 'sun' },
  { value: 'dark', label: '暗色 · 石墨灰', icon: 'moon' },
  { value: 'violet', label: '紫蓝 · 霓光', icon: 'sparkles' },
] as const;

export function Settings({ account, agentRuntime = null, execute, busy }: {
  account: RuntimeStatus | null;
  agentRuntime?: AgentRuntimeState | null;
  execute: Execute;
  busy: boolean;
}) {
  const authenticated = !!account?.connected && !!account.authenticated;
  const [loginCommandError, setLoginCommandError] = useState<string | null>(null);
  const [theme, setTheme] = useState(readTheme);
  const [themeError, setThemeError] = useState<string | null>(null);
  const themeGroup = useId();
  const themeErrorId = useId();
  const themeRequest = useRef(0);
  async function changeTheme(value: typeof theme) {
    const request = ++themeRequest.current;
    const isCurrent = () => themeRequest.current === request && readTheme() === value;
    setTheme(value); setThemeError(null);
    try {
      await applyTheme(value);
      if (isCurrent()) localStorage.setItem('mixcat.theme', value);
    } catch (error) {
      if (isCurrent()) setThemeError(`主题偏好未保存：${messageOf(error)}`);
    }
  }
  const activeAgent: NativeAgentId = agentRuntime?.active ?? 'codex';
  const showCodexAccount = activeAgent === 'codex';
  const [panel, setPanel] = useState<'appearance' | 'startup' | 'runtime' | 'account'>('appearance');
  useEffect(() => {
    if (!showCodexAccount && panel === 'account') setPanel('runtime');
  }, [showCodexAccount, panel]);
  const accountLogin = account?.login;
  async function changeAccountLogin(command: Extract<AppCommand, { type: 'login' | 'cancel_account_login' }>) {
    setLoginCommandError(null);
    try { await execute(command, undefined, { handleFailure: 'caller' }); }
    catch (error) { setLoginCommandError(commandMessage(error) || 'Codex 账号操作未完成，请重试。'); }
  }
  return (
    <main className="settings-page">
      <div className="page-heading"><h1>设置</h1></div>
      <div className="settings-layout">
        <nav className="settings-navigation" aria-label="设置分区">
          <button type="button" aria-current={panel === 'appearance' ? 'page' : undefined} onClick={() => setPanel('appearance')}>外观</button>
          <button type="button" aria-current={panel === 'startup' ? 'page' : undefined} onClick={() => setPanel('startup')}>启动</button>
          <button type="button" aria-current={panel === 'runtime' ? 'page' : undefined} onClick={() => setPanel('runtime')}>Agent 运行时</button>
          {showCodexAccount && <button type="button" aria-current={panel === 'account' ? 'page' : undefined} onClick={() => setPanel('account')}>Codex 账号</button>}
        </nav>
        <section className="appearance-settings" aria-labelledby="appearance-heading" hidden={panel !== 'appearance'}>
          <h2 id="appearance-heading">外观</h2>
          <div className="theme-picker" role="radiogroup" aria-labelledby={themeGroup} aria-describedby={themeError ? themeErrorId : undefined}>
            <span id={themeGroup}>主题</span>
            <div className="theme-picker-options">
              {appearanceThemes.map(({ value, label, icon }) => (
                <label className="theme-choice" key={value}>
                  <input type="radio" name={themeGroup} value={value} checked={theme === value} onChange={() => void changeTheme(value)} />
                  <Icon name={icon} size={16} />
                  <span>{label}</span>
                  <Icon name="check" size={14} />
                </label>
              ))}
            </div>
          </div>
          {themeError && <p id={themeErrorId} className="inline-error" role="alert">{themeError}</p>}
        </section>
        <section className="appearance-settings engine-autostart-settings" aria-labelledby="startup-heading" hidden={panel !== 'startup'}>
          <h2 id="startup-heading">启动</h2>
          <EngineAutostartSettings active={panel === 'startup'} />
        </section>
        <section className="appearance-settings agent-runtime-settings" aria-labelledby="agent-runtime-heading" hidden={panel !== 'runtime'}>
          <h2 id="agent-runtime-heading">Agent 运行时</h2>
          <AgentRuntimeSettings agentRuntime={agentRuntime} execute={execute} busy={busy} />
        </section>
        {showCodexAccount && (
          <AccountAccessCard
            title="Codex 账号"
            actionLabel="登录 Codex"
            settings
            hidden={panel !== 'account'}
            disabled={busy}
            phase={authenticated ? 'authenticated' : accountLogin?.phase ?? 'idle'}
            identity={account?.accountLabel}
            error={authenticated ? null : loginCommandError ?? account?.loginError ?? account?.error}
            onLogin={() => void changeAccountLogin({ type: 'login' })}
            onCancel={accountLogin?.phase === 'waiting'
              ? () => void changeAccountLogin({ type: 'cancel_account_login', requestId: accountLogin.requestId })
              : undefined}
          />
        )}
      </div>
    </main>
  );
}

export default function App() {
  const [attachmentImports] = useState(() => new SessionAttachmentImports((projectId, dirty) => {
    void window.mixcat?.setUnsaved?.(projectId, dirty);
  }));
  const [feedSnapshot, setFeedSnapshot] = useState<FeedSnapshot | null>(null);
  const [feedEventRevision, setFeedEventRevision] = useState(0);
  const acceptedFeed = useRef<FeedSnapshot | null>(null);
  function acceptFeed(next: FeedSnapshot) {
    const current = acceptedFeed.current;
    if ((current?.storageError && next.generation === current.generation) || (current && !(next.generation > current.generation || (next.generation === current.generation && (next.storageError || next.revision >= current.revision))))) return false;
    acceptedFeed.current = next; setFeedSnapshot(next); return true;
  }
  async function executeFeed(command: FeedCommand): Promise<FeedCommandResult> {
    const reply = await window.mixcat.command({ id: crypto.randomUUID(), command });
    if (!reply.feed) throw new Error('个人信息流未返回结果。');
    acceptFeed(reply.feed.snapshot);
    return reply.feed;
  }
  useEffect(() => {
    if (typeof window === 'undefined' || !window.mixcat?.subscribeFeed) return;
    const unsubscribe = window.mixcat.subscribeFeed(next => { if (acceptFeed(next)) setFeedEventRevision(value => value + 1); });
    void executeFeed({ type: 'feed_snapshot' }).catch(caught => reportError(messageOf(caught)));
    return unsubscribe;
  }, []);

  const [{ snapshot, snapshotReplayEpoch }, publishSnapshot] = useState<{ snapshot: AppSnapshot | null; snapshotReplayEpoch: number }>({ snapshot: null, snapshotReplayEpoch: 0 });
  const [failure, setFailure] = useState<{ message: string; command?: AppCommand } | null>(null);
  const errorScope = useRef(0), renderedScope = errorScope.current, error = failure?.message ?? null;
  function clearError() { errorScope.current++; setFailure(null); }
  function reportError(message: string, scope = errorScope.current) { if (scope === errorScope.current) setFailure({ message }); }
  const [pending, setPending] = useState<{ type: AppCommand['type']; projectId: string | undefined }[]>([]);
  const [openProject, setOpenProject] = useState(false);
  const [copyNotices] = useState<SessionCopyNoticeRegistry>(() => new Map());
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [compactShell, setCompactShell] = useState(() => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 1100px)').matches);
  const [compactSidebarOpen, setCompactSidebarOpen] = useState(false);
  const sidebarToggle = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia('(max-width: 1100px)');
    const update = () => setCompactShell(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);

  const [createdProjectId, setCreatedProjectId] = useState<string | null>(null);
  const [sidebar, setSidebar] = useState<HTMLElement | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [creatingRootIssue, setCreatingRootIssue] = useState(false);
  const [section, setSection] = useState<'projects' | 'feed' | 'todos' | 'notes' | 'canvases' | 'knowledge' | 'settings'>('projects');
  const [projectRouteState, setProjectRouteState] = useState<{ projectId: string; route: ProjectRoute } | null>(null);
  const [projectItems, setProjectItems] = useState<ItemSummary[]>([]);
  const [projectDocumentWarnings, setProjectDocumentWarnings] = useState<string[]>([]);
  const [projectItemsLoading, setProjectItemsLoading] = useState(false);
  const projectWorkspaceRef = useRef<ProjectWorkspaceHandle>(null);

  const sidebarScrollPositions = useRef(new Map<typeof section, number>());
  const waitingForSidebarList = useRef(false);
  useLayoutEffect(() => {
    if (!sidebar || section === 'settings') return;
    const top = sidebarScrollPositions.current.get(section) ?? 0;
    const restorePosition = () => {
      sidebar.scrollTop = top;
      return Math.abs(sidebar.scrollTop - top) < 1;
    };
    if (restorePosition()) return;

    waitingForSidebarList.current = true;
    const listeners = new AbortController();
    const stop = () => listeners.abort();
    const observer = new MutationObserver(() => { if (restorePosition()) stop(); });
    listeners.signal.addEventListener('abort', () => {
      observer.disconnect();
      waitingForSidebarList.current = false;
    }, { once: true });
    observer.observe(sidebar, { childList: true, subtree: true });
    for (const event of ['wheel', 'pointerdown', 'keydown', 'focusin']) sidebar.addEventListener(event, stop, { signal: listeners.signal });
    return stop;
  }, [section, sidebar]);

  const [settingsOverProject, setSettingsOverProject] = useState(false);
  const projectFocus = useRef<HTMLElement | null>(null);
  const foregroundSection = settingsOverProject ? 'settings' : section;
  const activeAgent: NativeAgentId = snapshot?.agentRuntime?.active ?? 'codex';
  const [canvasVisited, setCanvasVisited] = useState(false);
  const [projectMenu, setProjectMenu] = useState<(MenuLocation & { projectId: string }) | null>(null);
  const [projectAction, setProjectAction] = useState<{ projectId: string; type: 'rename' | 'reset' | 'delete' } | null>(null);
  const [sidebarSessionOverlay, setSidebarSessionOverlay] = useState(false);
  const projectMenuRef = useRef<HTMLDivElement>(null);
  const projectMenuTrigger = useRef<HTMLButtonElement | null>(null);
  useActionMenuPosition(projectMenuRef, projectMenu);

  const receiver = useRef<SnapshotReceiver | null>(null);
  const reviewActions = useRef(new Map<string, ReviewAction>());
  receiver.current ??= new SnapshotReceiver(
    async id => (await window.mixcat.command({ id: crypto.randomUUID(), command: { type: 'snapshot', projectId: id, background: true } })).snapshot,
    (nextSnapshot, nextEpoch) => publishSnapshot({ snapshot: nextSnapshot, snapshotReplayEpoch: nextEpoch }),
    caught => reportError(messageOf(caught)),
  );

  const busy = pending.length > 0;
  const attachmentNavigationPending = pending.some(request => request.type === 'create_project' || (request.type === 'snapshot'
    && request.projectId && request.projectId !== snapshot?.selected?.project.id));
  const pendingExecution = pending.some(request => request.projectId === snapshot?.selected?.project.id
    && ['start', 'send_message', 'retry_task', 'resume_session'].includes(request.type));

  async function execute(command: AppCommand, actionId?: string, options?: ExecuteOptions) {
    const request = { type: command.type, projectId: 'projectId' in command ? command.projectId : undefined };
    setPending(current => [...current, request]);
    const navigationToken = command.type === 'create_project' || (command.type === 'delete_project' && receiver.current!.snapshot?.selected?.project.id === command.projectId) ? receiver.current!.navigate(null)
      : command.type === 'snapshot' && command.projectId && !command.background ? receiver.current!.navigate(command.projectId) : undefined;
    if (navigationToken !== undefined) clearError();
    const scope = errorScope.current, fingerprint = JSON.stringify(command);
    const envelope = { id: actionId ?? crypto.randomUUID(), command };
    attachmentImports.beforeCommand(command, envelope.id, !!options?.confirmedReceipt);
    try {
      if (command.type === 'snapshot' && command.projectId && !command.background
        && (!openProject || section !== 'projects' || snapshot?.selected?.project.id !== command.projectId)) {
        const receiptId = attachmentImports.resetReceiptId(command.projectId);
        if (receiptId) {
          const receipt = await window.mixcat.inspect?.(receiptId).catch(() => null);
          attachmentImports.readResetReceipt(command.projectId, receipt);
        }
      }
      let reply: AppReply;
      if (options?.confirmedReceipt) {
        const { confirmedReceipt } = options;
        if (confirmedReceipt.id !== envelope.id || confirmedReceipt.status !== 'succeeded' || !confirmedReceipt.result) {
          throw Error('命令回执尚未确认。');
        }
        reply = confirmedReceipt.result;
      } else reply = await window.mixcat.command(envelope);
      if (!reply?.snapshot) throw new Error('未收到完整的操作回执。请核对后重试。');

      attachmentImports.afterCommand(command, envelope.id);
      if (command.type === 'delete_project' || command.type === 'reset_sessions') {
        discardSessionCopyNotices(copyNotices, command.projectId);
      } else if (command.type === 'delete_session') {
        discardSessionCopyNotices(copyNotices, command.projectId, command.sessionId);
      }

      const accept = () => receiver.current!.accept({ kind: 'full', snapshot: reply.snapshot }, navigationToken);
      if (command.type === 'save_session') flushSync(accept);
      else accept();

      if (scope === errorScope.current) {
        setFailure(current => (current?.command && JSON.stringify(current.command) === fingerprint ? null : current));
      }
      return reply;
    } catch (caught) {
      if (navigationToken !== undefined) receiver.current!.cancelNavigation(navigationToken);
      if (options?.handleFailure === 'caller') throw caught;
      if (scope === errorScope.current && !(command.type === 'update_project_item' && command.input.operation === 'delete')) {
        setFailure({ command, message: messageOf(caught) });
      }
      return null;
    } finally {
      setPending(current => current.filter(entry => entry !== request));
    }
  }

  const executeRef = useRef(execute);
  executeRef.current = execute;

  const selectedProject = openProject ? snapshot?.selected ?? null : null;
  const selectedProjectId = selectedProject?.project.id ?? null;
  const activeProjectRoute: ProjectRoute | null = selectedProject
    ? (projectRouteState?.projectId === selectedProject.project.id
        ? normalizeProjectRoute(projectRouteState.route, selectedProject)
        : defaultProjectRoute(selectedProject))
    : null;

  const itemsEpoch = useRef(0);
  const reloadProjectItems = useCallback(async () => {
    if (!selectedProjectId) {
      setProjectItems([]);
      setProjectDocumentWarnings([]);
      setProjectItemsLoading(false);
      return;
    }
    const generation = ++itemsEpoch.current;
    setProjectItemsLoading(true);
    const collected: ItemSummary[] = [], warnings = new Set<string>();
    for (const archived of [false, true]) {
      let cursor: string | undefined;
      do {
        const result = await executeRef.current({ type: 'search_project_items', projectId: selectedProjectId, query: { archived, limit: 200, cursor } });
        if (generation !== itemsEpoch.current) return;
        if (!result?.projectItems) { setProjectItemsLoading(false); return; }
        collected.push(...result.projectItems.items);
        cursor = result.projectItems.nextCursor ?? undefined;
        result.projectItems.documentWarnings?.forEach(warning => warnings.add(warning));
      } while (cursor);
    }
    if (generation === itemsEpoch.current) {
      setProjectItems(collected);
      setProjectDocumentWarnings([...warnings]);
      setProjectItemsLoading(false);
    }
  }, [selectedProjectId]);

  useEffect(() => {
    if (!selectedProjectId) {
      itemsEpoch.current++;
      setProjectItems([]);
      setProjectDocumentWarnings([]);
      setProjectItemsLoading(false);
      return;
    }
    void reloadProjectItems();
    return () => { itemsEpoch.current++; };
  }, [selectedProjectId, selectedProject?.managementRevision, reloadProjectItems]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (!window.mixcat) { reportError('桌面连接未就绪。请通过 Mixcat 桌面程序打开此工作台。'); return; }
    try {
      const unsubscribe = window.mixcat.subscribe(update => receiver.current!.accept(update));
      void execute({ type: 'snapshot' });
      return unsubscribe;
    } catch (caught) { reportError(messageOf(caught)); }
  }, []);

  useEffect(() => {
    const menu = projectMenuRef.current;
    if (!projectMenu || !menu || typeof document === 'undefined') return;
    menu.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
    const close = (event: PointerEvent) => {
      const target = event.target as Node;
      const trigger = projectMenuTrigger.current;
      const onToggleTrigger = !!trigger
        && typeof trigger.matches === 'function'
        && trigger.matches('.project-card-more, .project-sidebar-more')
        && typeof trigger.contains === 'function'
        && trigger.contains(target);
      if (!menu.contains(target) && !onToggleTrigger) setProjectMenu(null);
    };
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || !menu.contains(document.activeElement)) return;
      if (event.key === 'Escape') { event.preventDefault(); setProjectMenu(null); projectMenuTrigger.current?.focus({ preventScroll: true }); }
      else if (event.key === 'Tab') setProjectMenu(null);
      else moveMenuFocus(event, menu);
    };
    document.addEventListener('pointerdown', close); document.addEventListener('keydown', key);
    return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', key); };
  }, [projectMenu]);

  function openProjectMenu(event: ProjectMenuEvent, projectId: string) {
    event.preventDefault(); if (busy) return;
    const button = event.currentTarget, rect = button.getBoundingClientRect();
    if (event.type === 'click' && projectMenu?.projectId === projectId && projectMenuTrigger.current === button) {
      setProjectMenu(null);
      return;
    }
    projectMenuTrigger.current = button;
    if (event.type === 'click') setProjectMenu({ projectId, x: rect.right, y: rect.bottom + 4, anchor: button, alignEnd: true });
    else if ('clientX' in event && event.type === 'contextmenu' && (event.clientX || event.clientY)) setProjectMenu({ projectId, x: event.clientX, y: event.clientY });
    else setProjectMenu({ projectId, x: rect.left, y: rect.bottom + 4, anchor: button });
  }

  function closeProjectAction() {
    setProjectAction(null);
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => projectMenuTrigger.current?.focus({ preventScroll: true }));
    }
  }

  const menuTargetProject = snapshot?.projects.find(project => project.id === projectMenu?.projectId);
  const actionProject = snapshot?.projects.find(project => project.id === projectAction?.projectId);
  const projectActions = <>
    {projectMenu && (
      <div id="project-operations-menu" className="canvas-context-menu project-context-menu action-menu" role="menu" aria-label="项目操作" ref={projectMenuRef}>
        <button
          role="menuitem"
          disabled={!!menuTargetProject?.unavailable}
          onClick={() => { setProjectAction({ projectId: projectMenu.projectId, type: 'rename' }); setProjectMenu(null); }}
        >
          <Icon name="note" size={16} />重命名项目
        </button>
        <button
          role="menuitem"
          disabled={!!menuTargetProject?.unavailable}
          onClick={() => { setProjectAction({ projectId: projectMenu.projectId, type: 'reset' }); setProjectMenu(null); }}
        >
          <Icon name="reset" size={16} />重置全部会话
        </button>
        <button
          role="menuitem"
          className="danger-button"
          onClick={() => {
            if (snapshot?.selected?.project.id === projectMenu.projectId && !confirmProjectNavigation()) return;
            setProjectAction({ projectId: projectMenu.projectId, type: 'delete' });
            setProjectMenu(null);
          }}
        >
          <Icon name="close" size={16} />删除项目
        </button>
      </div>
    )}
    {projectAction && actionProject && (
      <ProjectActionDialog
        key={`${projectAction.projectId}:${projectAction.type}`}
        project={actionProject}
        action={projectAction.type}
        execute={execute}
        busy={busy}
        error={error}
        onPrepareReset={snapshot?.selected?.project.id === actionProject.id ? () => projectWorkspaceRef.current?.prepareReset() : undefined}
        onClose={closeProjectAction}
        onDone={reply => {
          if (projectAction.type === 'rename') {
            closeProjectAction();
          } else if (projectAction.type === 'reset') {
            if (reply.snapshot.selected?.project.id === actionProject.id) {
              setProjectRouteState({
                projectId: actionProject.id,
                route: defaultProjectRoute(reply.snapshot.selected),
              });
            }
            closeProjectAction();
          } else {
            if (!reply.snapshot.selected) {
              setOpenProject(false);
              setProjectRouteState(null);
            }
            setProjectAction(null);
          }
        }}
      />
    )}
  </>;

  function switchSection(next: typeof section) {
    if (next === section) return;
    if (sidebar && section !== 'settings' && !waitingForSidebarList.current) sidebarScrollPositions.current.set(section, sidebar.scrollTop);
    setSection(next);
  }
  function goSection(nextSection: Exclude<typeof section, 'projects'>) {
    if (nextSection === 'settings' && section === 'projects') {
      setProjectMenu(null);
      setSettingsOverProject(true);
      return;
    }
    if (!confirmProjectNavigation()) return;
    setProjectMenu(null);
    setSettingsOverProject(false);
    clearError(); setCreatedProjectId(null);
    if (nextSection === 'canvases') setCanvasVisited(true);
    switchSection(nextSection);
  }
  function goProjects() {
    setProjectMenu(null);
    if (settingsOverProject) {
      setSettingsOverProject(false);
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => projectFocus.current?.focus({ preventScroll: true }));
      }
      return;
    }
    if (!confirmProjectNavigation()) return;
    clearError(); setCreatedProjectId(null); setCreatingRootIssue(false);
    switchSection('projects'); setOpenProject(false); setProjectRouteState(null);
  }
  async function openProjectById(id: string) {
    setProjectMenu(null);
    const alreadyOpen = openProject && snapshot?.selected?.project.id === id;
    if (!alreadyOpen && !confirmProjectNavigation()) return;
    if (!alreadyOpen) setCreatedProjectId(null);
    switchSection('projects');
    const project = snapshot?.projects.find(item => item.id === id);
    const reply = await execute(project?.unavailable ? { type: 'create_project', root: project.root, name: project.name } : { type: 'snapshot', projectId: id });
    if (reply?.snapshot.selected) {
      setOpenProject(true);
      if (!alreadyOpen) {
        setProjectRouteState({
          projectId: reply.snapshot.selected.project.id,
          route: defaultProjectRoute(reply.snapshot.selected),
        });
      }
    }
  }
  function openCreatedProject(reply: AppReply) {
    setCreateOpen(false);
    setOpenProject(true);
    const created = reply.snapshot.selected;
    setCreatedProjectId(reply.projectCreated ? created?.project.id ?? null : null);
    if (created) {
      setProjectRouteState({
        projectId: created.project.id,
        route: defaultProjectRoute(created),
      });
    }
  }

  const sidebarShown = section !== 'settings';
  const compactDrawer = sidebarShown && compactShell;
  const sidebarExpanded = compactDrawer ? compactSidebarOpen : !sidebarCollapsed;
  const sidebarOverlay = compactDrawer && sidebarExpanded && !settingsOverProject;
  const projectObscured = sidebarOverlay || settingsOverProject;
  const sidebarLabel = sidebarExpanded ? '收起左侧抽屉' : '展开左侧抽屉';
  const shellClass = sidebarShown
    ? `app-shell-with-sidebar${compactDrawer ? ' app-shell-compact' : ''}${sidebarExpanded ? '' : ' workspace-sidebar-collapsed'}`
    : 'app-shell-settings';
  function closeSidebarOverlay() {
    setCompactSidebarOpen(false);
    sidebarToggle.current?.focus({ preventScroll: true });
  }

  function navigateWithinProject(nextRoute: ProjectRoute, options?: { skipLeaveCheck?: boolean }) {
    if (!selectedProject) return;
    if (!options?.skipLeaveCheck && activeProjectRoute && JSON.stringify(activeProjectRoute) !== JSON.stringify(nextRoute)) {
      if (projectWorkspaceRef.current && !projectWorkspaceRef.current.canLeaveCurrentView()) return;
    }
    setProjectRouteState({ projectId: selectedProject.project.id, route: nextRoute });
    if (sidebarOverlay) closeSidebarOverlay();
  }

  async function handleCreateChatSession() {
    if (!selectedProject || busy) return;
    if (projectWorkspaceRef.current && !projectWorkspaceRef.current.canLeaveCurrentView()) return;
    const beforeIds = new Set(selectedProject.sessions.map(session => session.id));
    const name = nextChatSessionName(selectedProject.sessions);
    const reply = await execute({
      type: 'save_session',
      projectId: selectedProject.project.id,
      session: { kind: 'chat', name },
    });
    const nextSelected = reply?.snapshot.selected;
    if (!nextSelected) return;
    const created = nextSelected.sessions.find(session => session.kind === 'chat' && !beforeIds.has(session.id))
      ?? nextSelected.sessions.findLast(session => session.kind === 'chat' && session.name === name);
    if (created) {
      setProjectRouteState({
        projectId: nextSelected.project.id,
        route: { kind: 'chat', sessionId: created.id },
      });
      if (sidebarOverlay) closeSidebarOverlay();
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => projectWorkspaceRef.current?.focusSessionComposer());
      }
    }
  }

  function dismissError() {
    setFailure(null);
    if (typeof document === 'undefined') return;
    const projectTab = settingsOverProject ? null : document.querySelector<HTMLButtonElement>('.workspace-sidebar [aria-current=page]:enabled');
    const target = projectTab ?? document.querySelector<HTMLButtonElement>('.icon-rail [aria-current=page]');
    target?.focus({ preventScroll: true });
  }

  const inOpenProject = section === 'projects' && !!selectedProject && !!activeProjectRoute;
  const settingsPage = <Settings account={snapshot?.account ?? null} agentRuntime={snapshot?.agentRuntime ?? null} execute={execute} busy={busy} />;
  const errorBanner = error && (
    <div className="error-banner" role="alert">
      <span><strong>操作未完成</strong>{error}</span>
      <button className="icon-button dialog-close" aria-label="关闭错误提示" onClick={dismissError}><Icon name="close" size={16} /></button>
    </div>
  );

  return (
    <SessionAttachmentContext value={{ imports: attachmentImports, navigationPending: attachmentNavigationPending }}>
      <div
        className={`app-shell ${shellClass}`}
        onFocusCapture={event => {
          const { target } = event;
          if (foregroundSection === 'projects' && typeof HTMLElement !== 'undefined' && target instanceof HTMLElement
            && target.closest('.workspace-sidebar, .workspace-shell')?.parentElement === event.currentTarget) {
            projectFocus.current = target;
          }
        }}
        onKeyDown={event => {
          if (!sidebarOverlay || event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing
            || document.querySelector('dialog:modal')
            || [...document.querySelectorAll('[role=menu], :popover-open')].some(layer => layer.getClientRects().length)) return;
          event.preventDefault();
          closeSidebarOverlay();
        }}
      >
        <div className="window-titlebar" aria-hidden="true"><MixcatMark /><span>Mixcat</span></div>
        <nav className="icon-rail" aria-label="工作空间">
          <MixcatMark />
          <RailButton label="项目" icon="folder" current={foregroundSection === 'projects'} onClick={goProjects} />
          <RailButton label="信息流" icon="article" current={foregroundSection === 'feed'} onClick={() => goSection('feed')} />
          <RailButton label="待办" icon="checklist" current={foregroundSection === 'todos'} onClick={() => goSection('todos')} />
          <RailButton label="笔记" icon="note" current={foregroundSection === 'notes'} onClick={() => goSection('notes')} />
          <RailButton label="画布" icon="image" current={foregroundSection === 'canvases'} onClick={() => goSection('canvases')} />
          <RailButton label="知识库" icon="book" current={foregroundSection === 'knowledge'} onClick={() => goSection('knowledge')} />
          <RailButton label="设置" icon="sliders" current={foregroundSection === 'settings'} onClick={() => goSection('settings')} settings />
        </nav>
        <aside className="workspace-sidebar" data-section={section} data-project-open={inOpenProject || undefined} inert={settingsOverProject}>
          {sidebarShown && (
            <button
              ref={sidebarToggle}
              type="button"
              className="icon-button workspace-sidebar-toggle"
              aria-label={sidebarLabel}
              title={sidebarLabel}
              aria-controls="workspace-sidebar-content"
              aria-expanded={sidebarExpanded}
              onClick={() => compactDrawer ? setCompactSidebarOpen(value => !value) : setSidebarCollapsed(value => !value)}
            >
              <PixelIcon name="drawer" /><PixelIcon name="drawer-open" />
            </button>
          )}
          <nav id="workspace-sidebar-content" aria-label="当前模块" ref={setSidebar} inert={!sidebarExpanded}>
            {section === 'projects' && (inOpenProject ? (
              <ProjectSidebarNav
                projects={snapshot!.projects}
                snapshot={selectedProject!}
                items={projectItems}
                documentWarnings={projectDocumentWarnings}
                route={activeProjectRoute!}
                busy={busy}
                menuOpen={projectMenu?.projectId === selectedProject!.project.id}
                execute={execute}
                onBackToProjects={goProjects}
                onSwitchProject={id => void openProjectById(id)}
                onOpenProjectMenu={event => openProjectMenu(event, selectedProject!.project.id)}
                onNavigate={navigateWithinProject}
                onCreateChatSession={() => void handleCreateChatSession()}
                onCreateRootIssue={() => setCreatingRootIssue(true)}
                onChatSessionDeleted={deletedId => { projectWorkspaceRef.current?.discardSession(deletedId); }}
                onOverlayChange={setSidebarSessionOverlay}
              />
            ) : (
              <>
                <ul id="sidebar-project-list" className="sidebar-project-list workspace-list" aria-label="项目列表">
                  {snapshot?.projects.map(project => {
                    const active = openProject && snapshot.selected?.project.id === project.id;
                    return (
                      <li key={project.id}>
                        <button
                          type="button"
                          className={active ? 'active' : ''}
                          aria-current={active ? 'page' : undefined}
                          title={project.root}
                          disabled={busy}
                          onClick={() => void openProjectById(project.id)}
                          onContextMenu={event => openProjectMenu(event, project.id)}
                          onKeyDown={event => { if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) openProjectMenu(event, project.id); }}
                        >
                          <PixelIcon name="folder-small" />
                          <span className="sidebar-project-name" title={project.name}>{project.name}</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
                {snapshot && !snapshot.projects.length && <p className="sidebar-empty">暂无项目</p>}
              </>
            ))}
            {section === 'knowledge' && <p className="sidebar-empty">待定</p>}
          </nav>
        </aside>
        {sidebarOverlay && <button type="button" className="workspace-sidebar-backdrop" aria-label="关闭左侧抽屉" tabIndex={-1} onClick={closeSidebarOverlay} />}
        <div className="workspace-shell" inert={projectObscured}>
          {errorBanner}
          <div className="app-content">
            <PersonalTodos active={section === 'todos'} sidebar={sidebar} execute={execute} onSelect={sidebarOverlay ? closeSidebarOverlay : undefined} />
            <div className="notes-host" hidden={section !== 'notes'}><Notes sidebar={sidebar} obscured={sidebarOverlay} active={section === 'notes'} execute={execute} /></div>
            <div hidden={section !== 'feed'} style={{ height: '100%', width: '100%', minWidth: 0 }}><FeedWorkspace sidebar={sidebar} activeAgent={activeAgent} runtimeRevision={feedEventRevision} active={section === 'feed'} snapshot={feedSnapshot} execute={executeFeed} onError={() => {}} /></div>
            <div hidden={section !== 'canvases'} style={{ height: '100%', width: '100%', minWidth: 0 }}>{canvasVisited && <Suspense fallback={<div className="loading-state">正在打开画布…</div>}><Canvases sidebar={sidebar} active={section === 'canvases'} /></Suspense>}</div>
            {section === 'settings' && settingsPage}
            {section === 'knowledge' && <main className="pending-page"><h1>知识库</h1><p>待设计</p><p className="muted">这项功能尚未实现。</p></main>}
            {section === 'projects' && (snapshot ? openProject && snapshot.selected && activeProjectRoute ? (
              <SessionCopyNotices value={copyNotices}>
                <ProjectWorkspace
                  ref={projectWorkspaceRef}
                  fitInitialLayout={createdProjectId === snapshot.selected.project.id}
                  reviewActions={reviewActions.current}
                  settingsOverlayOpen={settingsOverProject}
                  obscured={projectObscured || createOpen || creatingRootIssue || !!projectMenu || !!projectAction || sidebarSessionOverlay}
                  key={snapshot.selected.project.id}
                  snapshot={snapshot.selected}
                  snapshotReplayEpoch={snapshotReplayEpoch}
                  runtime={snapshot.runtime}
                  execute={execute}
                  busy={busy}
                  pendingExecution={pendingExecution}
                  error={error}
                  onError={message => reportError(message, renderedScope)}
                  route={activeProjectRoute}
                  onRouteChange={navigateWithinProject}
                  items={projectItems}
                  documentWarnings={projectDocumentWarnings}
                  loadingItems={projectItemsLoading}
                  reloadItems={reloadProjectItems}
                />
              </SessionCopyNotices>
            ) : (
              <Projects projects={snapshot.projects} busy={busy} menuProjectId={projectMenu?.projectId} onCreate={() => setCreateOpen(true)} onOpen={openProjectById} onMenu={openProjectMenu} />
            ) : (
              <main className="loading-state">
                <span className="loading-mark" />
                <h1>{error ? '工作台暂不可用' : '正在打开工作空间'}</h1>
                <p>{error ? '修复连接后，可以重新加载项目。' : '读取本地项目与会话状态…'}</p>
                {error && <button className="button secondary" disabled={busy || !window.mixcat} onClick={() => execute({ type: 'snapshot' })}>重新加载</button>}
              </main>
            ))}
          </div>
        </div>
        {settingsOverProject && (
          <div className="workspace-shell project-settings-shell">
            <div className="app-content">{settingsPage}</div>
          </div>
        )}
        {createOpen && <CreateProject execute={execute} busy={busy} onClose={() => setCreateOpen(false)} onCreated={openCreatedProject} />}
        {creatingRootIssue && selectedProject && (
          <QuickCreateIssueDialog
            projectId={selectedProject.project.id}
            parentIssue={null}
            execute={execute}
            onClose={() => setCreatingRootIssue(false)}
            onCreated={async created => {
              setCreatingRootIssue(false);
              await reloadProjectItems();
              navigateWithinProject({ kind: 'issue-session', issueId: created.item.id });
            }}
          />
        )}
        {projectActions}
      </div>
    </SessionAttachmentContext>
  );
}
