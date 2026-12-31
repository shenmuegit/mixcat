import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import type { AppReply, ProjectSummary } from '../shared/types';
import { Dialog } from './Dialog';
import { commandMessage, type Execute } from './execute-command';
import { Icon, MixcatMark } from './Icon';
import { PixelIcon, type PixelIconName } from './PixelIcon';

export type ProjectMenuEvent = ReactMouseEvent<HTMLButtonElement> | ReactKeyboardEvent<HTMLButtonElement>;

const STATUS: Record<string, string> = {
  idle: '待开始',
  running: '运行中',
  pausing: '暂停中',
  paused: '已暂停',
  blocked: '需处理',
  completed: '已完成',
  queued: '等待中',
  failed: '失败',
  needs_reconciliation: '状态待核对',
  cancelled: '已取消',
};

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

function Status({ status }: { status: string }) {
  return <span className={`status status-${status}`}><span className="status-dot" />{STATUS[status] ?? status}</span>;
}

export function CreateProject({ execute, busy, onClose, onCreated }: {
  execute: Execute;
  busy: boolean;
  onClose: () => void;
  onCreated: (reply: AppReply) => void;
}) {
  const [name, setName] = useState('');
  const [root, setRoot] = useState('');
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
    } catch (error) { setFailure({ message: commandMessage(error), path: root }); }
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
      const reply = await execute({ type: 'create_project', name: projectName, root: path }, undefined, { handleFailure: 'caller' });
      if (reply) onCreated(reply);
    } catch (error) {
      const message = commandMessage(error);
      const accessDenied = isProjectDirectoryPermissionError(message, path);
      const failedDirectory = accessDenied || /项目目录不可用|本地项目绝对路径|目录不能经过符号链接|ENOENT:|ENOTDIR:/.test(message);
      setFailure({ message: accessDenied ? '无法访问项目目录，请检查目录权限。' : message, path: failedDirectory ? root : undefined });
    } finally { inFlight.current = false; }
  }

  return (
    <Dialog
      title="新建项目"
      closeLabel="关闭新建项目"
      className="project-dialog project-create-dialog"
      closeDisabled={busy}
      initialFocus={nameInput}
      onClose={() => { if (!inFlight.current) onClose(); }}
    >
      <form onSubmit={submit} className="project-create-form" aria-busy={busy}>
        <div className="form-stack project-create-body">
          <div className="project-create-field">
            <label htmlFor={nameId}>项目名称</label>
            <input
              id={nameId}
              ref={nameInput}
              required
              value={name}
              onChange={event => setName(event.target.value)}
              placeholder="例如：产品文档更新"
              aria-invalid={!!nameError || undefined}
              aria-describedby={nameError ? nameErrorId : undefined}
            />
            {nameError && <p id={nameErrorId} className="project-create-error" role="alert">{nameError}</p>}
          </div>
          <div className="project-create-field">
            <label htmlFor={directoryId}>项目目录</label>
            <div className="input-with-button">
              <input
                id={directoryId}
                ref={directory}
                required
                value={root}
                onChange={event => changeDirectory(event.target.value)}
                aria-invalid={directoryError ? true : undefined}
                aria-describedby={directoryError ? `${directoryErrorId} ${directoryHintId}` : directoryHintId}
              />
              <button type="button" className="button secondary" onClick={chooseDirectory} disabled={choosing || busy}>
                {choosing ? '选择中…' : '浏览'}
              </button>
            </div>
            {directoryError && <p id={directoryErrorId} className="project-create-error" role="alert">{directoryError}</p>}
            <p id={directoryHintId} className="field-note">会话数据、日志和结果保存在此目录。</p>
          </div>
        </div>
        {formError && <p className="inline-error" role="alert">{formError}</p>}
        <div className="modal-actions">
          <button type="button" className="button secondary" onClick={onClose} disabled={busy}>取消</button>
          <button className="button primary" disabled={busy || choosing || !projectName || !root.trim()}>
            {busy ? '创建中…' : '创建项目'}<Icon name="arrow" size={16} />
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function ProjectCard({ project, onOpen, onMenu, menuOpen, disabled }: {
  project: ProjectSummary;
  onOpen: () => void;
  onMenu: (event: ProjectMenuEvent) => void;
  menuOpen: boolean;
  disabled: boolean;
}) {
  const [pressedControl, setPressedControl] = useState<'project' | 'menu' | null>(null);
  useEffect(() => {
    if (!pressedControl || typeof window === 'undefined') return;
    const release = () => setPressedControl(null);
    const releaseKey = (event: KeyboardEvent) => { if (event.key === 'Enter' || event.key === ' ') release(); };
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

  return (
    <div className="project-card-entry">
      <button
        className="project-card"
        type="button"
        aria-keyshortcuts="Shift+F10"
        onClick={onOpen}
        onContextMenu={onMenu}
        data-key-pressed={pressedControl === 'project' || undefined}
        onKeyDown={event => {
          if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) onMenu(event);
          else press(event, 'project');
        }}
        disabled={disabled}
      >
        <div className="project-card-top"><span className="project-icon"><PixelIcon name="folder" /></span><Status status={project.status} /></div>
        <h2 title={project.name}>{project.name}</h2>
        {project.unavailable && <p className="inline-error" role="status">{project.unavailable}</p>}
        <div className="project-path" title={project.root}>{project.root}</div>
      </button>
      <button
        type="button"
        className="icon-button project-card-more"
        aria-label={`更多项目操作 · ${project.name}`}
        title="更多项目操作"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-controls={menuOpen ? 'project-operations-menu' : undefined}
        data-key-pressed={pressedControl === 'menu' || undefined}
        onKeyDown={event => press(event, 'menu')}
        disabled={disabled}
        onClick={onMenu}
        onContextMenu={onMenu}
      >
        <Icon name="more" size={16} />
      </button>
    </div>
  );
}

export function RailButton({ label, icon, current, settings, onClick }: {
  label: string;
  icon: PixelIconName;
  current: boolean;
  settings?: boolean;
  onClick: () => void;
}) {
  const [keyPressed, setKeyPressed] = useState(false);
  useEffect(() => {
    if (!keyPressed || typeof window === 'undefined') return;
    const release = () => setKeyPressed(false);
    window.addEventListener('blur', release);
    return () => window.removeEventListener('blur', release);
  }, [keyPressed]);
  return (
    <button
      type="button"
      className={`icon-button ${settings ? 'rail-settings' : 'rail-section'}`}
      aria-label={label}
      title={label}
      aria-current={current ? 'page' : undefined}
      data-key-pressed={keyPressed || undefined}
      onClick={onClick}
      onKeyDown={event => { if (!event.nativeEvent.isComposing && !event.repeat && (event.key === 'Enter' || event.key === ' ')) setKeyPressed(true); }}
      onKeyUp={event => { if (event.key === 'Enter' || event.key === ' ') setKeyPressed(false); }}
      onBlur={() => setKeyPressed(false)}
    >
      <PixelIcon name={icon} /><span className="visually-hidden">{label}</span>
    </button>
  );
}

export function Projects({ projects, busy, menuProjectId, onCreate, onOpen, onMenu }: {
  projects: ProjectSummary[];
  busy: boolean;
  menuProjectId?: string;
  onCreate: () => void;
  onOpen: (id: string) => void;
  onMenu: (event: ProjectMenuEvent, projectId: string) => void;
}) {
  return (
    <main className="projects-page project-home">
      <div className="page-heading">
        <h1>项目</h1>
        <button className="button secondary" onClick={onCreate} disabled={busy}><Icon name="plus" size={16} />新建项目</button>
      </div>
      {projects.length ? (
        <div className="project-grid">
          {projects.map(project => (
            <ProjectCard
              key={project.id}
              project={project}
              onOpen={() => onOpen(project.id)}
              onMenu={event => onMenu(event, project.id)}
              menuOpen={menuProjectId === project.id}
              disabled={busy}
            />
          ))}
        </div>
      ) : (
        <section className="empty-workspace">
          <MixcatMark />
          <h2>从一个项目开始</h2>
          <p>选择项目目录，直接开启对话或围绕 Issue 逐步推进任务。</p>
          <button className="button secondary" onClick={onCreate} disabled={busy}><Icon name="plus" size={16} />新建项目</button>
        </section>
      )}
    </main>
  );
}

export function ProjectActionDialog({ project, action, execute, busy, error, onPrepareReset, onClose, onDone }: {
  project: ProjectSummary;
  action: 'rename' | 'reset' | 'delete';
  execute: Execute;
  busy: boolean;
  error: string | null;
  onPrepareReset?(): ((dismissed: boolean) => void) | undefined;
  onClose: () => void;
  onDone: (reply: AppReply) => void;
}) {
  const [name, setName] = useState(project.name);
  const rename = action === 'rename';
  const reset = action === 'reset';

  async function submit(event: FormEvent) {
    event.preventDefault();
    const finalizeReset = reset ? onPrepareReset?.() : undefined;
    const reply = await execute(
      rename
        ? { type: 'rename_project', projectId: project.id, name: name.trim() }
        : reset
          ? { type: 'reset_sessions', projectId: project.id, confirmed: true }
          : { type: 'delete_project', projectId: project.id, confirmedRoot: project.root },
    );
    if (reply) {
      finalizeReset?.(false);
      onDone(reply);
    }
  }

  return (
    <Dialog
      title={rename ? '重命名项目' : reset ? '重置全部会话' : '删除项目'}
      className="project-action-dialog"
      closeDisabled={busy}
      onClose={onClose}
    >
      <form className="form-stack" onSubmit={submit}>
        {error && <p className="inline-error" role="alert">{error}</p>}
        {rename ? (
          <label>
            项目名称
            <input autoFocus required maxLength={100} value={name} onChange={event => setName(event.target.value)} />
          </label>
        ) : reset ? (
          <>
            <p>确认清空「{project.name}」下的全部临时会话与 Issue 执行会话记录，并恢复为初始会话？</p>
            <p className="muted">项目目录中的源码文件、Issue 工作项与 Markdown 文档将完整保留。此操作无法撤销。</p>
          </>
        ) : (
          <>
            <p>永久删除「{project.name}」及目录中的所有文件？</p>
            <code style={{ overflowWrap: 'anywhere' }}>{project.root}</code>
            <p className="muted">此操作无法撤销。</p>
          </>
        )}
        <div className="modal-actions">
          <button autoFocus={!rename} className="button secondary" type="button" onClick={onClose} disabled={busy}>取消</button>
          <button className={`button primary${rename ? '' : ' danger-button'}`} disabled={busy || (rename && !name.trim())}>
            {rename ? '保存名称' : reset ? '确认重置' : '确认删除'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
