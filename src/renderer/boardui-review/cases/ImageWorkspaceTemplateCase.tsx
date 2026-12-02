import { useEffect, useId, useRef, useState, type FormEvent, type MouseEvent } from 'react';
import { Dialog } from '../../Dialog';
import { Icon } from '../../Icon';
import { ImageAttachmentPreview } from '../../ImageAttachmentPreview';
import {
  imageRuns, loadWorkspaceImage, recordedRuns, runScenarios,
  type RunScenario, type SampleImageRun, type WorkspaceImage,
} from './image-workspace-samples';

type AssetSelection = { assets: readonly WorkspaceImage[]; id: string };
type RunActions = { stopped?: boolean; cancelRequested?: boolean };
type AssistantReference = { asset: WorkspaceImage; runId: string };
type AssistantMessage = { text: string; reference?: AssistantReference };

const stateIcons = { queued: 'nodes', failed: 'alert', unknown: 'alert', succeeded: 'check' } as const;

function ImageWorkflowGraph({ modelAvailable }: { modelAvailable: boolean }) {
  return <section className="image-template-canvas" aria-label="原生画布样例">
    <header className="workspace-template-section-head">
      <h2>原生画布</h2>
      <span className="image-template-graph-label">松湖与林脊</span>
    </header>
    <ol className="image-template-graph" aria-label="工作流节点">
      <li><strong>模型加载</strong><span data-unavailable={!modelAvailable}>
        {modelAvailable ? '图像模型样例' : '检查点未配置'}
      </span></li>
      <li><strong>K 采样器</strong><span>风景生成</span></li>
      <li><strong>保存图像</strong><span>原生输出</span></li>
    </ol>
  </section>;
}

function OutcomeGroup({ title, assets, reveal, onPreview, onReference }: {
  title: string;
  assets: readonly WorkspaceImage[];
  reveal?: boolean;
  onPreview(event: MouseEvent<HTMLButtonElement>, selection: AssetSelection): void;
  onReference(asset: WorkspaceImage): void;
}) {
  return <section className="image-template-outcomes" aria-label={title}>
    <h4>{title}</h4>
    <ul className="image-template-outcome-grid">
      {assets.map(image => <li key={image.id} className="image-template-outcome">
        <img src={image.source} alt={image.label} data-reveal={reveal ? '' : undefined} />
        <div className="image-template-outcome-copy">
          <strong>{image.label}</strong>
          <div className="image-template-outcome-meta">
            <code>{image.id}</code><span title={image.path}>{image.path}</span>
          </div>
          <div className="image-template-outcome-actions">
            <button type="button" className="review-button" aria-label={`打开成果 ${image.label}`}
              onClick={event => onPreview(event, { assets, id: image.id })}>打开成果</button>
            <button type="button" className="review-button" aria-label={`引用到助手并反馈 ${image.label}`}
              onClick={() => onReference(image)}>引用到助手并反馈</button>
          </div>
        </div>
      </li>)}
    </ul>
  </section>;
}

function RunDetails({ run, actions, reveal, onStop, onCancel, onPreview, onReference }: {
  run: SampleImageRun;
  actions: RunActions;
  reveal: boolean;
  onStop(): void;
  onCancel(): void;
  onPreview(event: MouseEvent<HTMLButtonElement>, selection: AssetSelection): void;
  onReference(asset: WorkspaceImage): void;
}) {
  return <section className="image-template-run-detail" aria-label="选中运行详情">
    <div className="image-template-run-status" data-scenario={run.scenario}>
      <Icon name={stateIcons[run.scenario]} size={18} />
      <div><h3>{run.title}</h3><p>{run.status}</p></div>
    </div>
    <dl className="image-template-run-meta">
      <div><dt>运行编号</dt><dd><code>{run.id}</code></dd></div>
      <div><dt>原生运行 ID</dt><dd>{run.promptId ? <code>{run.promptId}</code> : '未取得回执'}</dd></div>
      {run.provider && <div><dt>供应商</dt><dd>{run.provider}</dd></div>}
    </dl>
    {run.error && <p className={run.scenario === 'failed' ? 'workspace-template-error' : 'image-template-warning'}>
      {run.error}
    </p>}
    {run.scenario === 'queued' && <>
      <div className="image-template-run-actions">
        <button type="button" className="review-button" aria-disabled={!!actions.stopped}
          onClick={() => { if (!actions.stopped) onStop(); }}>停止等待</button>
        <button type="button" className="review-button" aria-disabled={!!actions.cancelRequested}
          onClick={() => { if (!actions.cancelRequested) onCancel(); }}>请求远端取消</button>
      </div>
      {(actions.stopped || actions.cancelRequested) && <ul className="image-template-run-events" role="status">
        {actions.stopped && <li>已停止本地等待</li>}
        {actions.cancelRequested && <li>已请求远端取消，等待供应商确认</li>}
      </ul>}
    </>}
    {run.outputs && <OutcomeGroup title="原生工作流成果" assets={run.outputs} reveal={reveal}
      onPreview={onPreview} onReference={onReference} />}
    {run.recovered && <OutcomeGroup title="恢复的供应商中间产物" assets={run.recovered}
      onPreview={onPreview} onReference={onReference} />}
  </section>;
}

export function ImageWorkspaceTemplateCase() {
  const id = useId();
  const [scenario, setScenario] = useState<RunScenario>('succeeded');
  const [receiving, setReceiving] = useState(false);
  const [recordsOpen, setRecordsOpen] = useState(false);
  const [selectedRunId, setSelectedRunId] = useState<string>();
  const [selectedImage, setSelectedImage] = useState<AssetSelection | null>(null);
  const [admittedRuns, setAdmittedRuns] = useState<SampleImageRun[]>([]);
  const [actions, setActions] = useState<Partial<Record<string, RunActions>>>({});
  const [text, setText] = useState('');
  const [reference, setReference] = useState<AssistantReference>();
  const [messages, setMessages] = useState<AssistantMessage[]>([]);
  const runTrigger = useRef<HTMLButtonElement>(null);
  const recordHeading = useRef<HTMLSpanElement>(null);
  const previewTrigger = useRef<HTMLButtonElement | null>(null);
  const assistant = useRef<HTMLTextAreaElement>(null);
  const nextRun = useRef(30);
  const history = [...admittedRuns, ...recordedRuns];
  const currentRun = scenario === 'missing-model' ? undefined
    : scenario === 'queued' ? admittedRuns[0] ?? imageRuns.queued : imageRuns[scenario];
  const selectedRun = history.find(run => run.id === selectedRunId);

  useEffect(() => {
    if (!receiving) return;
    const timer = window.setTimeout(() => {
      const sequence = String(nextRun.current++).padStart(3, '0');
      const admitted: SampleImageRun = {
        ...imageRuns.queued, id: `RUN-130-${sequence}`, promptId: `PROMPT-130-${sequence}-A`,
      };
      setAdmittedRuns(previous => [admitted, ...previous]);
      setReceiving(false);
      setScenario('queued');
      setSelectedRunId(admitted.id);
    }, 450);
    return () => window.clearTimeout(timer);
  }, [receiving]);

  function openRecords() {
    setSelectedRunId(currentRun?.id);
    setRecordsOpen(true);
  }
  function closeRecords() {
    setRecordsOpen(false);
    requestAnimationFrame(() => runTrigger.current?.focus({ preventScroll: true }));
  }
  function openPreview(event: MouseEvent<HTMLButtonElement>, selection: AssetSelection) {
    previewTrigger.current = event.currentTarget;
    setSelectedImage(selection);
  }
  function closePreview() {
    setSelectedImage(null);
    requestAnimationFrame(() => previewTrigger.current?.focus({ preventScroll: true }));
  }
  function applyRunAction(runId: string, action: keyof RunActions) {
    setActions(previous => ({ ...previous, [runId]: { ...previous[runId], [action]: true } }));
  }
  function addReference(run: SampleImageRun, asset: WorkspaceImage) {
    setReference({ runId: run.id, asset });
    setRecordsOpen(false);
    requestAnimationFrame(() => assistant.current?.focus());
  }
  function submitFeedback(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!text.trim() && !reference) return;
    setMessages(previous => [...previous, { text: text.trim(), reference }]);
    setText('');
    setReference(undefined);
  }

  return <div className="image-workspace-template">
    <div className="workspace-template-scenario" role="group" aria-label="运行样例">
      {runScenarios.map(item => <button type="button" key={item.id} className="review-button"
        aria-pressed={scenario === item.id}
        onClick={() => { setReceiving(false); setScenario(item.id); }}>{item.label}</button>)}
    </div>
    <div className="image-template-toolbar">
      <p id={`${id}-availability`} aria-live="polite" data-scenario={scenario}>
        <Icon name={receiving ? 'nodes' : currentRun ? stateIcons[currentRun.scenario] : 'alert'} size={16} />
        {receiving ? '正在受理样例运行…' : currentRun?.status ?? '先在样例中选择一个可用的模型。'}
      </p>
      <button type="button" className="review-button" ref={runTrigger} aria-haspopup="dialog" onClick={openRecords}>运行记录</button>
      <button type="button" className="review-button workspace-template-primary"
        aria-describedby={`${id}-availability`} aria-disabled={!currentRun || receiving}
        onClick={() => { if (currentRun && !receiving) setReceiving(true); }}>
        <Icon name="play" size={16} />{receiving ? '正在受理…' : '运行工作流'}
      </button>
    </div>
    <div className="image-template-workspace">
      <ImageWorkflowGraph modelAvailable={!!currentRun} />
      <aside className="image-template-assistant" aria-labelledby={`${id}-assistant`}>
        <h2 id={`${id}-assistant`}>ComfyUI 助手</h2>
        <div className="image-template-conversation" role="log" aria-label="样例会话">
          <p>生成完成后，可从运行记录选择成果并发给助手。</p>
          {messages.map((message, index) => <article key={index} className="image-template-assistant-message">
            {message.reference && <span>引用 {message.reference.asset.label} · {message.reference.runId}</span>}
            {message.text && <p>{message.text}</p>}
          </article>)}
        </div>
        <form className="image-template-assistant-form" onSubmit={submitFeedback}>
          <label htmlFor={`${id}-assistant-input`}>发送给 ComfyUI 助手</label>
          {reference && <div className="image-template-reference">
            <span>{reference.asset.label} · {reference.runId} · {reference.asset.id}</span>
            <button type="button" className="review-button" aria-label="移除成果引用"
              onClick={() => { setReference(undefined); assistant.current?.focus(); }}><Icon name="close" size={14} /></button>
          </div>}
          <textarea ref={assistant} id={`${id}-assistant-input`} rows={3} value={text}
            placeholder="说明想调整的画面细节" onChange={event => setText(event.target.value)} />
          <button type="submit" className="review-button workspace-template-primary" disabled={!text.trim() && !reference}>发送</button>
        </form>
      </aside>
    </div>
    {recordsOpen && <Dialog title="运行记录" className="workspace-template-dialog image-template-dialog"
      titleContent={<span tabIndex={-1} ref={recordHeading}>运行记录</span>}
      closeLabel="关闭运行记录" initialFocus={recordHeading} onClose={closeRecords}>
      <div className="image-template-records">
        <ul className="image-template-history" aria-label="样例运行列表">
          {history.map(run => <li key={run.id}>
            <button type="button" className="review-button" aria-pressed={selectedRunId === run.id}
              onClick={() => setSelectedRunId(run.id)}>
              <strong>{run.title}</strong><span>{run.status} · {run.id}</span>
            </button>
          </li>)}
        </ul>
        {selectedRun ? <RunDetails key={selectedRun.id} run={selectedRun} actions={actions[selectedRun.id] ?? {}}
          reveal={selectedRun.id === currentRun?.id}
          onStop={() => applyRunAction(selectedRun.id, 'stopped')}
          onCancel={() => applyRunAction(selectedRun.id, 'cancelRequested')}
          onPreview={openPreview} onReference={asset => addReference(selectedRun, asset)} />
          : <p className="image-template-record-placeholder">选择一条运行查看状态与成果。</p>}
      </div>
    </Dialog>}
    {selectedImage && <ImageAttachmentPreview images={selectedImage.assets} initialId={selectedImage.id}
      loadImage={loadWorkspaceImage} onClose={closePreview} />}
  </div>;
}
