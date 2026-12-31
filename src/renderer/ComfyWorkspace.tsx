import { useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react';
import type { GraphView, RunView } from '../shared/comfy';
import type { ComfyFeedback, ComfyRunPage, ComfyVersions, ComfyWorkspaceCommand } from '../shared/comfy-workspace';
import type { AppSnapshot, ProjectSnapshot } from '../shared/types';
import { ComfyProviderSettings } from './ComfyProviderSettings';
import { ComfyRunHistory } from './ComfyRunHistory';
import { Dialog } from './Dialog';
import type { Execute } from './execute-command';
import type { ReviewAction } from './HumanReviews';
import { SessionPane, type SessionPaneHandle, type SessionWorkRequest } from './SessionPane';

type WorkspaceInput = ComfyWorkspaceCommand extends infer T ? T extends { projectId: string } ? Omit<T, 'projectId'> : never : never;

export interface ComfyWorkspaceHandle {
  prepareReset(): ((dismissed: boolean) => void) | undefined;
}

export interface ComfyWorkspaceProps {
  snapshot: ProjectSnapshot;
  snapshotReplayEpoch?: number;
  runtime: AppSnapshot['runtime'];
  execute: Execute;
  busy: boolean;
  pendingExecution?: boolean;
  error: string | null;
  onError: (error: string) => void;
  reviewActions?: Map<string, ReviewAction>;
  obscured?: boolean;
  fitInitialLayout?: boolean;
  workRequest?: SessionWorkRequest;
  onDirty?: (dirty: boolean) => void;
  onSelectSession?: (sessionId: string) => void;
  ref?: Ref<ComfyWorkspaceHandle>;
}

export function selectedComfyReference(view: GraphView) {
  if (!view.selectedNodeIds.length) throw Error('请先在原生画布中选中节点。');
  return `请查看当前选中的 ComfyUI 节点。\n工作流上下文：${JSON.stringify(view.observation)}\n子图路径：${JSON.stringify(view.subgraphPath)}\n选中节点：${JSON.stringify(view.selectedNodeIds)}`;
}

export function ComfyWorkspace(props: ComfyWorkspaceProps) {
  const { snapshot, obscured = false } = props, projectId = snapshot.project.id, sessionId = 'comfy-assistant';
  const [assistantOpen, setAssistantOpen] = useState(true), [providersOpen, setProvidersOpen] = useState(false), [runsOpen, setRunsOpen] = useState(false), [versionsOpen, setVersionsOpen] = useState(false);
  const [overlay, setOverlay] = useState(false), [sessionOverlay, setSessionOverlay] = useState(false), [generation, setGeneration] = useState<number | null>(null), [attempt, setAttempt] = useState(0);
  const [preparation, setPreparation] = useState<'preparing' | 'ready' | 'error' | 'closed'>('preparing'), [error, setError] = useState(''), [pending, setPending] = useState('');
  const [page, setPage] = useState<ComfyRunPage>({ runs: [] }), [versions, setVersions] = useState<ComfyVersions>({ versions: [], recovery: [] }), [version, setVersion] = useState(''), [recoveryRequestId, setRecoveryRequestId] = useState('');
  const [selectedRun, setSelectedRun] = useState<RunView | null>(null), [feedback, setFeedback] = useState<SessionWorkRequest>();
  const [copyNoticeTarget, setCopyNoticeTarget] = useState<HTMLDivElement | null>(null);
  const frame = useRef<HTMLDivElement>(null), pane = useRef<SessionPaneHandle>(null), alive = useRef(true), layoutSequence = useRef(0);
  const loadedMore = useRef(false);
  const loadedCursors = useRef<string[]>([]), refreshCursor = useRef(0);
  const refreshingRuns = useRef(false);
  const runSelection = useRef<string | undefined>(undefined), runsOpener = useRef<HTMLButtonElement>(null);
  const providersOpener = useRef<HTMLButtonElement>(null), assistantToggle = useRef<HTMLButtonElement>(null);
  useImperativeHandle(props.ref, () => ({
    prepareReset: () => pane.current?.prepareReset(),
  }));
  useEffect(() => { if (props.workRequest) { setFeedback(props.workRequest); setAssistantOpen(true); } }, [props.workRequest?.id]);
  const hidden = obscured || overlay || sessionOverlay || providersOpen || runsOpen || versionsOpen || preparation === 'closed';
  const command = async (value: WorkspaceInput) => {
    if (!window.mixcat.comfyWorkspace) throw Error('Comfy 工作区连接尚未就绪。');
    return window.mixcat.comfyWorkspace({ ...value, projectId } as ComfyWorkspaceCommand);
  };
  useEffect(() => {
    alive.current = true;
    let current = true;
    void command({ type: 'bind' }).then(result => { if (current && result && 'generation' in result) setGeneration(result.generation); }).catch(caught => { if (current) { setPreparation('error'); setError(String(caught.message ?? caught)); } });
    return () => { current = false; alive.current = false; };
  }, [projectId, attempt]);
  useEffect(() => {
    const update = () => setOverlay(!!document.querySelector('dialog:modal'));
    const observer = new MutationObserver(update);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['open'] });
    update();
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (generation === null) return;
    const update = () => {
      const sequence = ++layoutSequence.current, rect = frame.current?.getBoundingClientRect();
      const bounds = !hidden && rect && rect.width > 0 && rect.height > 0 ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null;
      void command({ type: 'layout', generation, bounds }).then(() => { if (alive.current && sequence === layoutSequence.current && bounds) setPreparation('ready'); }).catch(caught => { if (alive.current && sequence === layoutSequence.current) { setPreparation('error'); setError(String(caught.message ?? caught)); } });
    };
    const observer = new ResizeObserver(update);
    if (frame.current) observer.observe(frame.current);
    update();
    window.addEventListener('resize', update);
    return () => { layoutSequence.current++; observer.disconnect(); window.removeEventListener('resize', update); void command({ type: 'layout', generation, bounds: null }).catch(() => {}); };
  }, [generation, hidden]);
  async function refreshRuns(cursor?: string) {
    const next = await command({ type: 'runs', cursor, selectedRunId: runSelection.current }) as ComfyRunPage;
    if (cursor) { loadedMore.current = true; if (!loadedCursors.current.includes(cursor)) loadedCursors.current.push(cursor); }
    if (alive.current) setPage(current => {
      const merged = cursor ? { ...next, runs: [...new Map([...current.runs, ...next.runs].map(run => [run.id, run])).values()] } : loadedMore.current ? { ...current, runs: [...next.runs, ...current.runs.filter(run => !next.runs.some(fresh => fresh.id === run.id))] } : next;
      return { ...merged, runs: merged.runs.map(run => next.selectedRun?.id === run.id ? next.selectedRun : run) };
    });
    if (alive.current && next.selectedRun) setSelectedRun(current => current?.id === next.selectedRun!.id ? next.selectedRun! : current);
    if (!cursor && loadedCursors.current.length) {
      const older = await command({ type: 'runs', cursor: loadedCursors.current[refreshCursor.current++ % loadedCursors.current.length] }) as ComfyRunPage;
      if (alive.current) setPage(current => ({ ...current, runs: current.runs.map(run => older.runs.find(update => update.id === run.id) ?? run) }));
    }
  }
  useEffect(() => {
    if (preparation === 'closed' || pending === 'close' || pending === 'retry') return;
    let current = true;
    const refresh = () => {
      if (!refreshingRuns.current) {
        refreshingRuns.current = true;
        void refreshRuns().catch(() => {}).finally(() => { refreshingRuns.current = false; });
      }
      void command({ type: 'request', request: { type: 'summary' } }).then(result => {
        if (current && alive.current && preparation === 'ready' && result && 'runtime' in result && result.runtime.status !== 'ready') {
          setPreparation('error');
          setError('Comfy 原生运行环境已停止，未完成运行需核对。请重新打开画布。');
        }
      }).catch(caught => { if (current && alive.current && preparation === 'ready') { setPreparation('error'); setError(String(caught.message ?? caught)); } });
    };
    refresh();
    const timer = window.setInterval(refresh, 3000);
    return () => { current = false; clearInterval(timer); };
  }, [projectId, preparation, runsOpen, pending]);
  async function act(name: string, action: () => Promise<void>) {
    setPending(name);
    setError('');
    try { await action(); } catch (caught) { if (alive.current) setError(String((caught as Error).message ?? caught)); }
    finally { if (alive.current) setPending(current => current === name ? '' : current); }
  }
  async function readGraph() { return await command({ type: 'request', request: { type: 'read_graph' } }) as GraphView; }
  async function referenceNodes() {
    const text = selectedComfyReference(await readGraph());
    if (alive.current) { setFeedback({ id: crypto.randomUUID(), sessionId, text }); setAssistantOpen(true); }
  }
  async function run() {
    const graph = await readGraph();
    await command({ type: 'request', request: { type: 'queue_graph', requestId: crypto.randomUUID(), expected: graph.observation } });
    await refreshRuns();
  }
  async function inspect(runId: string) {
    runSelection.current = runId;
    const cached = page.runs.find(item => item.id === runId);
    if (cached) setSelectedRun(cached);
    if (cached && cached.waiting !== false && !['needs_reconciliation', 'submission_unknown'].includes(cached.status)) return;
    const loaded = await command({ type: 'request', request: { type: 'read_run', runId } }) as RunView;
    if (alive.current && runSelection.current === runId) setSelectedRun(loaded);
  }
  async function stopRun(runId: string, action: 'stop_waiting' | 'cancel_remote') {
    const stopped = await command({ type: 'request', request: { type: 'stop_run', runId, action } }) as RunView;
    if (alive.current && runSelection.current === runId) setSelectedRun(stopped);
    await refreshRuns();
  }
  function closeRuns() {
    setRunsOpen(false);
    requestAnimationFrame(() => runsOpener.current?.focus({ preventScroll: true }));
  }
  function closeProviders() {
    setProvidersOpen(false);
    requestAnimationFrame(() => providersOpener.current?.focus({ preventScroll: true }));
  }
  async function output(targetRun: RunView, assetId: string, open: boolean) {
    const result = await command({ type: 'feedback', runId: targetRun.id, assetId }) as ComfyFeedback;
    if (!alive.current) return;
    setRunsOpen(false);
    setAssistantOpen(true);
    if (open) pane.current?.open(result.path);
    else setFeedback({ id: crypto.randomUUID(), sessionId, text: result.text, attachments: result.attachments });
  }
  return <main className="workbench session-workbench comfy-workspace">
    <header className="project-header"><div className="project-statusbar"><strong>ComfyUI</strong><span role="status">{preparation === 'ready' ? '原生画布已就绪' : preparation === 'preparing' ? '正在准备官方运行环境…' : preparation === 'closed' ? '画布已安全关闭' : '准备未完成'}</span></div><div className="project-controls">
      <button ref={providersOpener} className="button secondary compact" aria-haspopup="dialog" onClick={() => setProvidersOpen(true)}>供应商</button>
      <button ref={runsOpener} className="button secondary compact" aria-haspopup="dialog"
        onClick={() => { setRunsOpen(true); void act('runs', () => refreshRuns()); }}>运行记录 {page.runs.length}</button>
      <button className="button secondary compact" onClick={() => { setVersionsOpen(true); void act('versions', async () => { const result = await command({ type: 'versions' }) as ComfyVersions; if (alive.current) { setVersions(result); setVersion(result.recovery[0]?.beforeVersionId ?? result.versions[0] ?? ''); setRecoveryRequestId(result.recovery[0]?.requestId ?? ''); } }); }}>版本恢复</button>
      <button className="button secondary compact" disabled={preparation !== 'ready' || !!pending} onClick={() => void act('reference', referenceNodes)}>引用选中节点</button>
      <button className="button primary compact" disabled={preparation !== 'ready' || !!pending} onClick={() => void act('run', run)}>{pending === 'run' ? '正在受理…' : '运行工作流'}</button>
      <button ref={assistantToggle} className="button secondary compact" aria-expanded={assistantOpen} aria-controls="node-details-drawer" onClick={() => setAssistantOpen(open => !open)}>{assistantOpen ? '收起助手' : '打开助手'}</button>
    </div></header>
    {error && !runsOpen && <p className="inline-error" role="alert">{error}</p>}
    <div className={`workbench-body${assistantOpen ? '' : ' details-collapsed'}`}>
      <section className="comfy-canvas-column" aria-label="ComfyUI 原生画布">
        <div className="comfy-native-frame" ref={frame} tabIndex={-1}>
          {preparation !== 'ready' && <div className="panel-empty">
            <h3>{preparation === 'preparing' ? '正在准备官方 ComfyUI' : preparation === 'closed' ? '画布已关闭' : 'ComfyUI 准备未完成'}</h3>
            <p>首次启动需要准备官方 CPU 运行环境。准备完成后才可运行工作流。</p>
            {preparation !== 'preparing' && <button className="button secondary" disabled={!!pending} onClick={() => void act('retry', async () => { await command({ type: 'retry' }); setPreparation('preparing'); setGeneration(null); setAttempt(value => value + 1); })}>重新打开画布</button>}
          </div>}
        </div>
      </section>
      <aside id="node-details-drawer" className="detail-panel session-detail" hidden={!assistantOpen} aria-label="ComfyUI 助手">
        <div className="comfy-session-actions">
          <button className="text-button" onClick={() => pane.current?.history()}>项目会话历史</button>
          <button className="text-button" onClick={() => pane.current?.reviews()}>待人工核对</button>
          <button className="text-button" onClick={() => void props.execute({ type: 'stop_session', projectId, sessionId })}>停止助手本轮</button>
        </div>
        <SessionPane
          snapshot={props.snapshot}
          snapshotReplayEpoch={props.snapshotReplayEpoch}
          runtime={props.runtime}
          execute={props.execute}
          busy={props.busy}
          error={props.error}
          onError={props.onError}
          reviewActions={props.reviewActions}
          onDirty={props.onDirty}
          ref={pane}
          sessionId={sessionId}
          visible={assistantOpen}
          onClose={() => { setAssistantOpen(false); assistantToggle.current?.focus({ preventScroll: true }); }}
          onOpen={() => setAssistantOpen(true)}
          onSelect={id => { if (id !== sessionId) props.onSelectSession?.(id); }}
          obscured={obscured || providersOpen || runsOpen || versionsOpen}
          onObscured={setSessionOverlay}
          copyNoticeTarget={copyNoticeTarget}
          workRequest={feedback ?? props.workRequest}
        />
      </aside>
      <div className="comfy-canvas-footer">
        <div className="comfy-canvas-status" ref={setCopyNoticeTarget}><span>完整官方画布 · 使用项目供应商连接</span></div>
        <button className="text-button" disabled={!!pending || preparation === 'closed'} onClick={() => void act('close', async () => { await command({ type: 'close' }); if (alive.current) setPreparation('closed'); })}>安全关闭画布</button>
      </div>
    </div>
    {providersOpen && <ComfyProviderSettings projectId={projectId} onClose={closeProviders} />}
    {runsOpen && <ComfyRunHistory page={page} selected={selectedRun} error={error} loading={pending === 'runs'} busy={!!pending}
      onClose={closeRuns} onMore={cursor => void act('more', () => refreshRuns(cursor))}
      onSelect={runId => void act('inspect', () => inspect(runId))}
      onStop={(runId, action) => void act(action, () => stopRun(runId, action))}
      onAsset={(targetRun, assetId, open) => void act(open ? 'open' : 'feedback', () => output(targetRun, assetId, open))} />}
    {versionsOpen && <Dialog title="恢复原生工作流版本" onClose={() => setVersionsOpen(false)}>{error && <p className="inline-error" role="alert">{error}</p>}<p className="field-note">恢复会先保存当前图的版本，再替换当前根工作流。不会运行模型。</p>{versions.recovery.length > 0 && <p className="inline-warning">有 {versions.recovery.length} 次编辑结果待核对，可选择其编辑前版本恢复。</p>}<label>工作流版本<select aria-label="工作流版本" value={version} onChange={event => { setVersion(event.target.value); setRecoveryRequestId(''); }}>{versions.versions.map(id => <option key={id} value={id}>{versions.recovery.some(item => item.beforeVersionId === id) ? '待核对编辑前 · ' : ''}{id.slice(0, 20)}</option>)}</select></label><label>要解决的待核对编辑<select aria-label="要解决的待核对编辑" value={recoveryRequestId} onChange={event => { setRecoveryRequestId(event.target.value); const recovery = versions.recovery.find(item => item.requestId === event.target.value); if (recovery) setVersion(recovery.beforeVersionId); }}><option value="">仅恢复版本</option>{versions.recovery.map(item => <option key={item.requestId} value={item.requestId}>{item.requestId}</option>)}</select></label><div className="modal-actions"><button className="button primary" disabled={!version || !!pending} onClick={() => void act('restore', async () => { const graph = await readGraph(); await command({ type: 'request', request: { type: 'restore_graph', requestId: crypto.randomUUID(), versionId: version, expected: graph.observation, ...(recoveryRequestId ? { recoveryRequestId } : {}) } }); setVersionsOpen(false); })}>恢复选中版本</button></div></Dialog>}
  </main>;
}
