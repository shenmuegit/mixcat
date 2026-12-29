import { Icon, MixcatMark } from './Icon';
import { PixelIcon, type PixelIconName } from './PixelIcon';
import { AccountAccessCard } from './AccountAccessCard';
import { AgentRuntimeSettings } from './AgentRuntimeSettings';
import { EngineAutostartSettings } from './EngineAutostartSettings';
import { moveMenuFocus, useActionMenuPosition, type MenuLocation } from './action-menu';
import { Dialog } from './Dialog';
import { commandMessage, type Execute, type ExecuteOptions } from './execute-command';
import { FeedWorkspace } from './FeedWorkspace';
import type { FeedCommand, FeedCommandResult, FeedSnapshot } from '../shared/feed';
import { SnapshotReceiver } from '../shared/snapshots';
import { Notes } from './Notes';
import { PersonalTodos } from './PersonalTodos';
import { discardSessionCopyNotices, SessionCopyNotices, type SessionCopyNoticeRegistry } from './MessageCopyFeedback';
import { SessionAttachmentContext, SessionAttachmentImports } from './session-attachment-imports';
import { ProjectWorkspace, confirmProjectNavigation } from './ProjectManagement';
import type { ReviewAction } from './HumanReviews';
import { lazy, Suspense, useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type MouseEvent as ReactMouseEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { flushSync } from 'react-dom';
import type { AgentRuntimeState, AppCommand, AppReply, AppSnapshot, NativeAgentId, ProjectSummary, RuntimeStatus } from '../shared/types';
import { BUILTIN_TEMPLATES, type BuiltinTemplateId } from '../shared/templates';
import { TemplateSetup } from './TemplateSetup';
import { applyTheme, readTheme } from './theme';
const Canvases = lazy(async () => { await import('./canvas-assets'); return import('./Canvases'); });

const STATUS: Record<string, string> = { idle: '待开始', running: '运行中', pausing: '暂停中', paused: '已暂停', blocked: '需处理', completed: '已完成', queued: '等待中', waiting_source: '等待源任务', failed: '失败', needs_reconciliation: '状态待核对', released: '已交接', delivered: '已投递', pending: '待交接', cancelled: '已取消' };
type ProjectMenuEvent = ReactMouseEvent<HTMLButtonElement> | ReactKeyboardEvent<HTMLButtonElement>;

function messageOf(error: unknown) { return error instanceof Error ? error.message : String(error); }
function isProjectDirectoryPermissionError(message: string, directory: string) {
  const deniedPaths = /\b(?:EACCES|EPERM):[^\r\n]*?'([^\r\n]+)'/.exec(message)?.[1];
  if (!deniedPaths) return false;
  function pathKey(path: string) {
    const escaped = path.replaceAll('\\', '/').replace(/^\/\/\?\//, '').replace(/(?<=.)\/+/g, '/').replace(/[%?#]/g, encodeURIComponent);
    const url = new URL(/^[a-z]:\//i.test(escaped) ? 'file:///' + escaped : escaped, window.location.href);
    const normalized = decodeURIComponent(url.pathname).replace(/\/+$/, '');
    return /^\/[a-z]:/i.test(normalized) ? normalized.toLowerCase() : normalized;
  }
  try {
    const root = pathKey(directory);
    return deniedPaths.split("' -> '").some(path => {
      const denied = pathKey(path);
      return denied === root || denied.startsWith(root + '/');
    });
  } catch { return false; }
}
function Status({ status }: { status: string }) { return <span className={`status status-${status}`}><span className="status-dot" />{STATUS[status] ?? status}</span>; }
function CreateProject({ execute, busy, onClose, onCreated }: { execute: Execute; busy: boolean; onClose: () => void; onCreated: (reply: AppReply) => void }) {
  const [name, setName] = useState('');
  const [root, setRoot] = useState('');
  const [template, setTemplate] = useState<BuiltinTemplateId>('research-analysis');
  const [choosing, setChoosing] = useState(false);
  const inFlight = useRef(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const directory = useRef<HTMLInputElement>(null);
  const nameId = useId();
  const directoryId = useId();
  const directoryHintId = useId();
  const directoryErrorId = useId();
  const nameErrorId = useId();
  const projectName = name.trim();
  const nameError = projectName.includes('\0') ? '项目名称包含无效字符。'
    : projectName.length > 100 ? '项目名称不能超过 100 个字符。' : null;
  const [failure, setFailure] = useState<{ message: string; path?: string } | null>(null);
  const directoryError = failure?.path === root ? failure.message : null;
  const formError = failure?.path === undefined ? failure?.message : null;
  useEffect(() => { if (failure?.path === root) directory.current?.focus(); }, [failure, root]);
  function changeDirectory(value: string) { setRoot(value); setFailure(null); }

  async function chooseDirectory() {
    setChoosing(true);
    try {
      const path = await window.mixcat.chooseDirectory();
      if (path) changeDirectory(path);
    }
    catch (error) { setFailure({ message: commandMessage(error), path: root }); }
    finally { setChoosing(false); }
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    const path = root.trim();
    if (inFlight.current || busy || choosing || !projectName || !path) return;
    if (nameError) { nameInput.current?.focus(); return; }
    inFlight.current = true;
    setFailure(null);
    try {
      const reply = await execute({ type: 'create_project', name: projectName, root: path, template }, undefined, { handleFailure: 'caller' });
      if (reply) onCreated(reply);
    } catch (error) {
      const message = commandMessage(error);
      const accessDenied = isProjectDirectoryPermissionError(message, path);
      const failedDirectory = accessDenied || /项目目录不可用|本地项目绝对路径|目录不能经过符号链接|ENOENT:|ENOTDIR:/.test(message);
      setFailure({ message: accessDenied ? '无法访问项目目录，请检查目录权限。' : message, path: failedDirectory ? root : undefined });
    } finally { inFlight.current = false; }
  }
  return <Dialog title="新建项目" closeLabel="关闭新建项目" className="project-dialog project-create-dialog" closeDisabled={busy}
    initialFocus={nameInput} onClose={() => { if (!inFlight.current) onClose(); }}>
    <form onSubmit={submit} className="project-create-form" aria-busy={busy}>
      <div className="form-stack project-create-body">
        <div className="project-create-field">
          <label htmlFor={nameId}>项目名称</label>
          <input id={nameId} ref={nameInput} required value={name} onChange={event => setName(event.target.value)}
            placeholder="例如：产品文档更新" aria-invalid={!!nameError || undefined} aria-describedby={nameError ? nameErrorId : undefined} />
          {nameError && <p id={nameErrorId} className="project-create-error" role="alert">{nameError}</p>}
        </div>
        <div className="project-create-field">
          <label htmlFor={directoryId}>项目目录</label>
          <div className="input-with-button">
            <input id={directoryId} ref={directory} required value={root} onChange={event => changeDirectory(event.target.value)}
              aria-invalid={directoryError ? true : undefined} aria-describedby={directoryError ? `${directoryErrorId} ${directoryHintId}` : directoryHintId} />
            <button type="button" className="button secondary" onClick={chooseDirectory} disabled={choosing || busy}>{choosing ? '选择中…' : '浏览'}</button>
          </div>
          {directoryError && <p id={directoryErrorId} className="project-create-error" role="alert">{directoryError}</p>}
          <p id={directoryHintId} className="field-note">会话数据、日志和结果保存在此目录。</p>
        </div>
        <fieldset className="template-choices" disabled={busy}>
          <legend>工作流模板</legend>
          <div className="template-choice-grid">{BUILTIN_TEMPLATES.map(item =>
            <label key={item.id} className="template-choice">
              <span className="template-choice-copy">
                <span className="template-choice-heading"><strong>{item.name}</strong><small>{item.nodeCount} 个节点</small></span>
                <span className="template-description">{item.description}</span>
              </span>
              <input type="radio" name="template" value={item.id} checked={template === item.id} onChange={() => setTemplate(item.id)} />
            </label>
          )}</div>
        </fieldset>
      </div>
      {formError && <p className="inline-error" role="alert">{formError}</p>}
      <div className="modal-actions">
        <button type="button" className="button secondary" onClick={onClose} disabled={busy}>取消</button>
        <button className="button primary" disabled={busy || choosing || !projectName || !root.trim()}>{busy ? '创建中…' : '创建项目'}<Icon name="arrow" size={16} /></button>
      </div>
    </form>
  </Dialog>;
}

function ProjectCard({ project, onOpen, onMenu, menuOpen, disabled }: { project: ProjectSummary; onOpen: () => void; onMenu: (event: ProjectMenuEvent) => void; menuOpen: boolean; disabled: boolean }) {
  const [pressedControl, setPressedControl] = useState<'project' | 'menu' | null>(null);
  useEffect(() => {
    if (!pressedControl) return;
    const release = () => setPressedControl(null);
    const releaseKey = (event: KeyboardEvent) => { if (event.key === 'Enter' || event.key === ' ') release(); };
    // Activation can move focus into the menu or disable the card while the project opens.
    window.addEventListener('keyup', releaseKey, true);
    window.addEventListener('blur', release);
    return () => {
      window.removeEventListener('keyup', releaseKey, true);
      window.removeEventListener('blur', release);
    };
  }, [pressedControl]);
  function press(event: ReactKeyboardEvent<HTMLButtonElement>, control: 'project' | 'menu') {
    if (!event.nativeEvent.isComposing && !event.repeat && (event.key === 'Enter' || event.key === ' ')) setPressedControl(control);
  }

  return <div className="project-card-entry">
    <button className="project-card" type="button" aria-keyshortcuts="Shift+F10" onClick={onOpen} onContextMenu={onMenu}
      data-key-pressed={pressedControl === 'project' || undefined} onKeyDown={event => {
        if (event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10') onMenu(event);
        else press(event, 'project');
      }} disabled={disabled}>
      <div className="project-card-top"><span className="project-icon"><PixelIcon name="folder" /></span><Status status={project.status} /></div>
      <h2 title={project.name}>{project.name}</h2>{project.unavailable && <p className="inline-error" role="status">{project.unavailable}</p>}
      <div className="project-path" title={project.root}>{project.root}</div>
    </button>
    <button type="button" className="icon-button project-card-more" aria-label={`更多项目操作 · ${project.name}`} title="更多项目操作"
      aria-haspopup="menu" aria-expanded={menuOpen} aria-controls={menuOpen ? 'project-operations-menu' : undefined}
      data-key-pressed={pressedControl === 'menu' || undefined} onKeyDown={event => press(event, 'menu')}
      disabled={disabled} onClick={onMenu} onContextMenu={onMenu}><Icon name="more" size={16} /></button>
  </div>;
}

function RailButton({ label, icon, current, settings, onClick }: {
  label: string; icon: PixelIconName; current: boolean; settings?: boolean; onClick: () => void;
}) {
  const [keyPressed, setKeyPressed] = useState(false);
  useEffect(() => {
    if (!keyPressed) return;
    const release = () => setKeyPressed(false);
    window.addEventListener('blur', release);
    return () => window.removeEventListener('blur', release);
  }, [keyPressed]);
  return <button type="button" className={`icon-button ${settings ? 'rail-settings' : 'rail-section'}`} aria-label={label} title={label}
    aria-current={current ? 'page' : undefined} data-key-pressed={keyPressed || undefined} onClick={onClick}
    onKeyDown={event => { if (!event.nativeEvent.isComposing && !event.repeat && (event.key === 'Enter' || event.key === ' ')) setKeyPressed(true); }}
    onKeyUp={event => { if (event.key === 'Enter' || event.key === ' ') setKeyPressed(false); }}
    onBlur={() => setKeyPressed(false)}>
    <PixelIcon name={icon} /><span className="visually-hidden">{label}</span>
  </button>;
}

function Projects({ projects, busy, menuProjectId, onCreate, onOpen, onMenu }: { projects: ProjectSummary[]; busy: boolean; menuProjectId?: string; onCreate: () => void; onOpen: (id: string) => void; onMenu: (event: ProjectMenuEvent, projectId: string) => void }) {
  return <main className="projects-page project-home"><div className="page-heading"><h1>项目</h1><button className="button secondary" onClick={onCreate} disabled={busy}><Icon name="plus" size={16} />新建项目</button></div>{projects.length ? <div className="project-grid">{projects.map(project => <ProjectCard key={project.id} project={project} onOpen={() => onOpen(project.id)} onMenu={event => onMenu(event, project.id)} menuOpen={menuProjectId === project.id} disabled={busy} />)}</div> : <section className="empty-workspace"><MixcatMark /><h2>从一个项目开始</h2><p>选择项目目录，和节点逐步讨论需求。</p><button className="button secondary" onClick={onCreate} disabled={busy}><Icon name="plus" size={16} />新建项目</button></section>}</main>;
}
function ProjectActionDialog({ project, action, execute, busy, error, onClose, onDone }: { project: ProjectSummary; action: 'rename' | 'delete'; execute: Execute; busy: boolean; error: string | null; onClose: () => void; onDone: (reply: AppReply) => void }) {
  const [name, setName] = useState(project.name);
  const rename = action === 'rename';
  async function submit(event: FormEvent) {
    event.preventDefault();
    const reply = await execute(rename ? { type: 'rename_project', projectId: project.id, name: name.trim() } : { type: 'delete_project', projectId: project.id, confirmedRoot: project.root });
    if (reply) onDone(reply);
  }
  return <Dialog title={rename ? '重命名项目' : '删除项目'} className="project-action-dialog" closeDisabled={busy} onClose={onClose}><form className="form-stack" onSubmit={submit}>
    {error && <p className="inline-error" role="alert">{error}</p>}
    {rename ? <label>项目名称<input autoFocus required maxLength={100} value={name} onChange={event => setName(event.target.value)} /></label> : <>
      <p>永久删除「{project.name}」及目录中的所有文件？</p>
      <code style={{ overflowWrap: 'anywhere' }}>{project.root}</code>
      <p className="muted">此操作无法撤销。</p>
    </>}
    <div className="modal-actions"><button autoFocus={!rename} className="button secondary" type="button" onClick={onClose} disabled={busy}>取消</button><button className={`button primary${rename ? '' : ' danger-button'}`} disabled={busy || rename && !name.trim()}>{rename ? '保存名称' : '确认删除'}</button></div>
  </form></Dialog>;
}
const appearanceThemes = [
  { value: 'light', label: '浅色', icon: 'sun' },
  { value: 'dark', label: '暗色 · 石墨灰', icon: 'moon' },
  { value: 'violet', label: '紫蓝 · 霓光', icon: 'sparkles' },
] as const;

export function Settings({ account, agentRuntime = null, execute, busy }: { account: RuntimeStatus | null; agentRuntime?: AgentRuntimeState | null; execute: Execute; busy: boolean }) {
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
  return <main className="settings-page">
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
            {appearanceThemes.map(({ value, label, icon }) => <label className="theme-choice" key={value}>
              <input type="radio" name={themeGroup} value={value} checked={theme === value} onChange={() => void changeTheme(value)} />
              <Icon name={icon} size={16} />
              <span>{label}</span>
              <Icon name="check" size={14} />
            </label>)}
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
      {showCodexAccount && <AccountAccessCard title="Codex 账号" actionLabel="登录 Codex" settings hidden={panel !== 'account'} disabled={busy}
        phase={authenticated ? 'authenticated' : accountLogin?.phase ?? 'idle'} identity={account?.accountLabel}
        error={authenticated ? null : loginCommandError ?? account?.loginError ?? account?.error}
        onLogin={() => void changeAccountLogin({ type: 'login' })}
        onCancel={accountLogin?.phase === 'waiting'
          ? () => void changeAccountLogin({ type: 'cancel_account_login', requestId: accountLogin.requestId }) : undefined} />}
    </div>
  </main>;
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
    if (current?.storageError && next.generation === current.generation || current && !(next.generation > current.generation || next.generation === current.generation && (next.storageError || next.revision >= current.revision))) return false;
    acceptedFeed.current = next; setFeedSnapshot(next); return true;
  }
  async function executeFeed(command: FeedCommand): Promise<FeedCommandResult> { const reply = await window.mixcat.command({ id: crypto.randomUUID(), command }); if (!reply.feed) throw new Error('个人信息流未返回结果。'); acceptFeed(reply.feed.snapshot); return reply.feed; }
  useEffect(() => { if (!window.mixcat?.subscribeFeed) return; const unsubscribe = window.mixcat.subscribeFeed(next => { if (acceptFeed(next)) setFeedEventRevision(value => value + 1); }); void executeFeed({ type: 'feed_snapshot' }).catch(caught => reportError(messageOf(caught))); return unsubscribe; }, []);
  const [{ snapshot, snapshotReplayEpoch }, publishSnapshot] = useState<{ snapshot: AppSnapshot | null; snapshotReplayEpoch: number }>({ snapshot: null, snapshotReplayEpoch: 0 });
  const [failure, setFailure] = useState<{ message: string; command?: AppCommand } | null>(null);
  const errorScope = useRef(0), renderedScope = errorScope.current, error = failure?.message ?? null;
  function clearError() { errorScope.current++; setFailure(null); }
  function reportError(message: string, scope = errorScope.current) { if (scope === errorScope.current) setFailure({ message }); }
  const [pending, setPending] = useState<{ type: AppCommand['type']; projectId: string | undefined }[]>([]);
  const [openProject, setOpenProject] = useState(false);
  const [copyNotices] = useState<SessionCopyNoticeRegistry>(() => new Map());
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [compactShell, setCompactShell] = useState(() => typeof window !== 'undefined' && window.matchMedia('(max-width: 1100px)').matches);
  const [compactSidebarOpen, setCompactSidebarOpen] = useState(false);
  const sidebarToggle = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const query = window.matchMedia('(max-width: 1100px)');
    const update = () => setCompactShell(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  const [createdProjectId, setCreatedProjectId] = useState<string | null>(null);
  const [sidebar, setSidebar] = useState<HTMLElement | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [setupProject, setSetupProject] = useState<{ id: string; autoReuseOnCreate: boolean; retryUnfinishedOnOpen?: boolean } | null>(null);
  const [section, setSection] = useState<'projects' | 'feed' | 'todos' | 'notes' | 'canvases' | 'knowledge' | 'settings'>('projects');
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

    // Collections remount when their module is shown and populate the list after the request returns.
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
  const supportsCodexPlugins = snapshot?.agentRuntime?.providers.find(provider => provider.id === activeAgent)?.capabilities.supportsCodexPlugins ?? true;
  const activeSetup = supportsCodexPlugins && openProject && section === 'projects' && snapshot?.selected?.project.id === setupProject?.id ? setupProject : null;
  const setupStatus = snapshot?.selected?.templateSetup?.status;
  const setupNeedsAttention = supportsCodexPlugins && (setupStatus === 'pending' || setupStatus === 'partial');
  const [canvasVisited, setCanvasVisited] = useState(false);
  const [projectMenu, setProjectMenu] = useState<(MenuLocation & { projectId: string }) | null>(null);
  const canPrepareSkipped = supportsCodexPlugins && openProject && snapshot?.selected?.project.id === projectMenu?.projectId
    && snapshot?.selected?.templateSetup?.items.some(item => item.state === 'skipped');
  const [projectAction, setProjectAction] = useState<{ projectId: string; type: 'rename' | 'delete' } | null>(null);
  const projectMenuRef = useRef<HTMLDivElement>(null);
  const projectMenuTrigger = useRef<HTMLButtonElement | null>(null);
  useActionMenuPosition(projectMenuRef, projectMenu);
  const receiver = useRef<SnapshotReceiver | null>(null);
  const reviewActions = useRef(new Map<string, ReviewAction>());
  receiver.current ??= new SnapshotReceiver(
    async id => (await window.mixcat.command({ id: crypto.randomUUID(), command: { type: 'snapshot', projectId: id, background: true } })).snapshot,
    (snapshot, snapshotReplayEpoch) => publishSnapshot({ snapshot, snapshotReplayEpoch }),
    caught => reportError(messageOf(caught)),
  );
  const busy = pending.some(request => request.type !== 'template_setup');
  const attachmentNavigationPending = pending.some(request => request.type === 'create_project' || request.type === 'snapshot'
    && request.projectId && request.projectId !== snapshot?.selected?.project.id);
  const projectBusy = busy || pending.some(request => request.type === 'template_setup' && request.projectId === snapshot?.selected?.project.id);
  const pendingExecution = pending.some(request => request.projectId === snapshot?.selected?.project.id && ['start', 'send_message', 'retry_task', 'resume', 'resume_node'].includes(request.type));
  async function execute(command: AppCommand, actionId?: string, options?: ExecuteOptions) {
    const request = { type: command.type, projectId: 'projectId' in command ? command.projectId : undefined };
    setPending(current => [...current, request]);
    const navigationToken = command.type === 'create_project' || command.type === 'delete_project' && receiver.current!.snapshot?.selected?.project.id === command.projectId ? receiver.current!.navigate(null)
      : command.type === 'snapshot' && command.projectId && !command.background ? receiver.current!.navigate(command.projectId) : undefined;
    if (navigationToken !== undefined) clearError();
    const scope = errorScope.current, fingerprint = JSON.stringify(command);
    const envelope = { id: actionId ?? crypto.randomUUID(), command };
    if (command.type === 'reset_workflow' && !options?.confirmedReceipt) attachmentImports.beginReset(command.projectId, envelope.id);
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
      if (command.type === 'reset_workflow') attachmentImports.finishReset(command.projectId, envelope.id, true);
      if (command.type === 'delete_project' || command.type === 'delete_node') {
        const nodeId = command.type === 'delete_node' ? command.nodeId : undefined;
        if (nodeId === undefined) attachmentImports.discardProject(command.projectId);
        else attachmentImports.discard(command.projectId, nodeId);
        discardSessionCopyNotices(copyNotices, command.projectId, nodeId);
      }
      const accept = () => receiver.current!.accept({ kind: 'full', snapshot: reply.snapshot }, navigationToken);
      // Publish the saved revision before the configuration editor releases its draft.
      if (command.type === 'save_node') flushSync(accept);
      else accept();
      if (scope === errorScope.current) setFailure(current => command.type === 'configure_template' && reply.catalog?.errors.length
        ? { command, message: `项目已创建，部分推荐能力尚未配置，请在节点配置中查看并调整：${reply.catalog.errors.join('；')}` }
        : current?.command && JSON.stringify(current.command) === fingerprint ? null : current);
      return reply;
    }
    catch (caught) {
      if (navigationToken !== undefined) receiver.current!.cancelNavigation(navigationToken);
      if (options?.handleFailure === 'caller') throw caught;
      // The document delete dialog handles version conflicts and keeps the retry beside the file name.
      if (scope === errorScope.current && !(command.type === 'update_project_item' && command.input.operation === 'delete')) setFailure({ command, message: command.type === 'configure_template' ? `项目已创建，推荐能力配置失败，可重试配置或在节点配置中调整：${messageOf(caught)}` : messageOf(caught) });
      return null;
    }
    finally { setPending(current => current.filter(entry => entry !== request)); }
  }
  useEffect(() => {
    if (!window.mixcat) { reportError('桌面连接未就绪。请通过 Mixcat 桌面程序打开此工作台。'); return; }
    try {
      const unsubscribe = window.mixcat.subscribe(update => receiver.current!.accept(update));
      void execute({ type: 'snapshot' });
      return unsubscribe;
    } catch (caught) { reportError(messageOf(caught)); }
  }, []);
  useEffect(() => {
    const menu = projectMenuRef.current;
    if (!projectMenu || !menu) return;
    menu.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
    const close = (event: PointerEvent) => {
      const target = event.target as Node;
      const trigger = projectMenuTrigger.current;
      if (!menu.contains(target) && !(trigger?.matches('.project-card-more') && trigger.contains(target))) setProjectMenu(null);
    };
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || !menu.contains(document.activeElement)) return;
      if (event.key === 'Escape') { event.preventDefault(); setProjectMenu(null); projectMenuTrigger.current?.focus({ preventScroll: true }); }
      else if (event.key === 'Tab') setProjectMenu(null);
      else moveMenuFocus(event, menu);
    };
    document.addEventListener('pointerdown', close); document.addEventListener('keydown', key);
    return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', key); };
  }, [projectMenu, canPrepareSkipped]);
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
    requestAnimationFrame(() => projectMenuTrigger.current?.focus({ preventScroll: true }));
  }
  const actionProject = snapshot?.projects.find(project => project.id === projectAction?.projectId);
  const projectActions = <>
    {projectMenu && <div id="project-operations-menu" className="canvas-context-menu project-context-menu action-menu" role="menu" aria-label="项目操作" ref={projectMenuRef}>
      <button role="menuitem" disabled={!!snapshot?.projects.find(project => project.id === projectMenu.projectId)?.unavailable} onClick={() => { setProjectAction({ projectId: projectMenu.projectId, type: 'rename' }); setProjectMenu(null); }}><Icon name="note" size={16} />重命名</button>
      {canPrepareSkipped && <button role="menuitem" disabled={projectBusy} onClick={() => { setSetupProject({ id: projectMenu.projectId, autoReuseOnCreate: false }); setProjectMenu(null); }}><Icon name="nodes" size={16} />准备模板能力</button>}
      <button role="menuitem" className="danger-button" onClick={() => { if (snapshot?.selected?.project.id === projectMenu.projectId && !confirmProjectNavigation()) return; setProjectAction({ projectId: projectMenu.projectId, type: 'delete' }); setProjectMenu(null); }}><Icon name="close" size={16} />删除项目</button>
    </div>}
    {projectAction && actionProject && <ProjectActionDialog key={`${projectAction.projectId}:${projectAction.type}`} project={actionProject} action={projectAction.type} execute={execute} busy={busy} error={error} onClose={closeProjectAction} onDone={reply => {
      if (projectAction.type === 'rename') closeProjectAction();
      else { if (!reply.snapshot.selected) setOpenProject(false); setProjectAction(null); }
    }} />}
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
    setSettingsOverProject(false);
    clearError(); setSetupProject(null); setCreatedProjectId(null);
    if (nextSection === 'canvases') setCanvasVisited(true);
    switchSection(nextSection);
  }
  function goProjects() {
    if (settingsOverProject) {
      setSettingsOverProject(false);
      requestAnimationFrame(() => projectFocus.current?.focus({ preventScroll: true }));
      return;
    }
    if (!confirmProjectNavigation()) return;
    clearError(); setSetupProject(null); setCreatedProjectId(null); switchSection('projects'); setOpenProject(false);
  }
  async function openProjectById(id: string) {
    const alreadyOpen = openProject && snapshot?.selected?.project.id === id;
    if (!alreadyOpen && !confirmProjectNavigation()) return;
    if (setupProject?.id !== id) setSetupProject(null);
    if (!alreadyOpen) setCreatedProjectId(null);
    switchSection('projects');
    const project = snapshot?.projects.find(project => project.id === id);
    const reply = await execute(project?.unavailable ? { type: 'create_project', root: project.root, name: project.name } : { type: 'snapshot', projectId: id });
    if (reply?.snapshot.selected) setOpenProject(true);
  }
  function openCreatedProject(reply: AppReply) {
    setCreateOpen(false);
    setOpenProject(true);
    const created = reply.projectCreated ? reply.snapshot.selected : null;
    setCreatedProjectId(created?.project.id ?? null);
    const replyAgent = reply.snapshot.agentRuntime?.active ?? activeAgent;
    const replySupportsPlugins = reply.snapshot.agentRuntime?.providers.find(provider => provider.id === replyAgent)?.capabilities.supportsCodexPlugins ?? supportsCodexPlugins;
    if (replySupportsPlugins && created?.templateSetup) setSetupProject({ id: created.project.id, autoReuseOnCreate: true });
  }
  function dismissError() {
    setFailure(null);
    const projectTab = settingsOverProject ? null : document.querySelector<HTMLButtonElement>('.project-view-nav [aria-current=page]:enabled');
    const target = projectTab ?? document.querySelector<HTMLButtonElement>('.icon-rail [aria-current=page]');
    target?.focus({ preventScroll: true });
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
  const settingsPage = <Settings account={snapshot?.account ?? null} agentRuntime={snapshot?.agentRuntime ?? null} execute={execute} busy={busy} />;
  const errorBanner = error && <div className="error-banner" role="alert"><span><strong>操作未完成</strong>{error}</span>
    {failure?.command?.type === 'configure_template' && section === 'projects' && openProject && failure.command.projectId === snapshot?.selected?.project.id && <button className="button secondary compact" disabled={busy} onClick={() => void execute(failure.command!)}>重试配置</button>}
    <button className="icon-button dialog-close" aria-label="关闭错误提示" onClick={dismissError}><Icon name="close" size={16} /></button>
  </div>;
  return <SessionAttachmentContext value={{ imports: attachmentImports, navigationPending: attachmentNavigationPending }}><div className={`app-shell ${shellClass}`} onFocusCapture={event => {
    const { target } = event;
    if (foregroundSection === 'projects' && target instanceof HTMLElement
      && target.closest('.workspace-sidebar, .workspace-shell')?.parentElement === event.currentTarget) projectFocus.current = target;
  }} onKeyDown={event => {
    if (!sidebarOverlay || event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing
      || document.querySelector('dialog:modal')
      || [...document.querySelectorAll('[role=menu], :popover-open')].some(layer => layer.getClientRects().length)) return;
    event.preventDefault();
    closeSidebarOverlay();
  }}><div className="window-titlebar" aria-hidden="true"><MixcatMark /><span>Mixcat</span></div>
    <nav className="icon-rail" aria-label="工作空间"><MixcatMark />
      <RailButton label="项目" icon="folder" current={foregroundSection === 'projects'} onClick={goProjects} />
      <RailButton label="信息流" icon="article" current={foregroundSection === 'feed'} onClick={() => goSection('feed')} />
      <RailButton label="待办" icon="checklist" current={foregroundSection === 'todos'} onClick={() => goSection('todos')} />
      <RailButton label="笔记" icon="note" current={foregroundSection === 'notes'} onClick={() => goSection('notes')} />
      <RailButton label="画布" icon="image" current={foregroundSection === 'canvases'} onClick={() => goSection('canvases')} />
      <RailButton label="知识库" icon="book" current={foregroundSection === 'knowledge'} onClick={() => goSection('knowledge')} />
      <RailButton label="设置" icon="sliders" current={foregroundSection === 'settings'} onClick={() => goSection('settings')} settings />
    </nav>
    <aside className="workspace-sidebar" data-section={section} inert={settingsOverProject}>
      {sidebarShown && <button ref={sidebarToggle} type="button" className="icon-button workspace-sidebar-toggle" aria-label={sidebarLabel}
        title={sidebarLabel} aria-controls="workspace-sidebar-content" aria-expanded={sidebarExpanded}
        onClick={() => compactDrawer ? setCompactSidebarOpen(value => !value) : setSidebarCollapsed(value => !value)}>
        <PixelIcon name="drawer" /><PixelIcon name="drawer-open" />
      </button>}
      <nav id="workspace-sidebar-content" aria-label="当前模块" ref={setSidebar} inert={!sidebarExpanded}>
      {section === 'projects' && <>
        <ul id="sidebar-project-list" className="sidebar-project-list workspace-list" aria-label="项目列表">{snapshot?.projects.map(project => {
          const active = openProject && snapshot.selected?.project.id === project.id;
          return <li key={project.id}><button type="button" className={active ? 'active' : ''} aria-current={active ? 'page' : undefined} title={project.root} disabled={busy} onClick={() => void openProjectById(project.id)} onContextMenu={event => openProjectMenu(event, project.id)} onKeyDown={event => { if (event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10') openProjectMenu(event, project.id); }}><PixelIcon name="folder-small" /><span className="sidebar-project-name" title={project.name}>{project.name}</span></button></li>;
        })}</ul>{snapshot && !snapshot.projects.length && <p className="sidebar-empty">暂无项目</p>}</>}
      {section === 'knowledge' && <p className="sidebar-empty">待定</p>}

    </nav></aside>
    {sidebarOverlay && <button type="button" className="workspace-sidebar-backdrop" aria-label="关闭左侧抽屉" tabIndex={-1} onClick={closeSidebarOverlay} />}
    <div className="workspace-shell" inert={projectObscured}>
      {section === 'projects' && openProject && snapshot?.selected && setupNeedsAttention && !activeSetup && <div className="template-setup-banner" role="status"><span>项目已创建，模板能力尚未全部就绪。</span><button className="button secondary compact" disabled={pending.some(request => request.type === 'template_setup' && request.projectId === snapshot.selected!.project.id)} onClick={() => setSetupProject({ id: snapshot.selected!.project.id, autoReuseOnCreate: false, retryUnfinishedOnOpen: true })}>继续准备模板能力</button></div>}
      {errorBanner}
      <div className="app-content">
        <PersonalTodos active={section === 'todos'} sidebar={sidebar} execute={execute} onSelect={sidebarOverlay ? closeSidebarOverlay : undefined} />
        <div className="notes-host" hidden={section !== 'notes'}><Notes sidebar={sidebar} obscured={sidebarOverlay} active={section === 'notes'} execute={execute} /></div>
        <div hidden={section !== 'feed'} style={{ height: '100%', width: '100%', minWidth: 0 }}><FeedWorkspace sidebar={sidebar} activeAgent={activeAgent} runtimeRevision={feedEventRevision} active={section === 'feed'} snapshot={feedSnapshot} execute={executeFeed} onError={() => {}} /></div>
        <div hidden={section !== 'canvases'} style={{ height: '100%', width: '100%', minWidth: 0 }}>{canvasVisited && <Suspense fallback={<div className="loading-state">正在打开画布…</div>}><Canvases sidebar={sidebar} active={section === 'canvases'} /></Suspense>}</div>
        {section === 'settings' && settingsPage}
        {section === 'knowledge' && <main className="pending-page"><h1>知识库</h1><p>待设计</p><p className="muted">这项功能尚未实现。</p></main>}
        {section === 'projects' && (snapshot ? openProject && snapshot.selected
          ? <SessionCopyNotices value={copyNotices}><ProjectWorkspace fitInitialLayout={createdProjectId === snapshot.selected.project.id} reviewActions={reviewActions.current} settingsOverlayOpen={settingsOverProject} obscured={projectObscured || createOpen || !!projectMenu || !!projectAction || !!activeSetup} key={snapshot.selected.project.id} snapshot={snapshot.selected} snapshotReplayEpoch={snapshotReplayEpoch} runtime={snapshot.runtime} execute={execute} busy={projectBusy} pendingExecution={pendingExecution} error={error} onError={message => reportError(message, renderedScope)} /></SessionCopyNotices>
          : <Projects projects={snapshot.projects} busy={busy} menuProjectId={projectMenu?.projectId} onCreate={() => setCreateOpen(true)} onOpen={openProjectById} onMenu={openProjectMenu} />
          : <main className="loading-state"><span className="loading-mark" /><h1>{error ? '工作台暂不可用' : '正在打开工作空间'}</h1><p>{error ? '修复连接后，可以重新加载项目。' : '读取本地项目与会话状态…'}</p>{error && <button className="button secondary" disabled={busy || !window.mixcat} onClick={() => execute({ type: 'snapshot' })}>重新加载</button>}</main>)}
      </div>
    </div>
    {settingsOverProject && <div className="workspace-shell project-settings-shell">
      <div className="app-content">{settingsPage}</div>
    </div>}
    {createOpen && <CreateProject execute={execute} busy={busy} onClose={() => setCreateOpen(false)} onCreated={openCreatedProject} />}
    {projectActions}
    {activeSetup && snapshot?.selected && <TemplateSetup key={activeSetup.id} projectId={activeSetup.id} projectRoot={snapshot.selected.project.root} execute={execute} progress={snapshot?.selected?.templateSetup} autoReuseOnCreate={activeSetup.autoReuseOnCreate} retryUnfinishedOnOpen={activeSetup.retryUnfinishedOnOpen} onClose={() => setSetupProject(current => current === activeSetup ? null : current)} />}
  </div></SessionAttachmentContext>;
}
