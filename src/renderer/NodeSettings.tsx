import { COMFY_TOOLS } from '../shared/comfy';
import { PersonalCapabilityFields } from './PersonalCapabilityFields';
import { useEffect, useId, useRef, useState } from 'react';
import { WORKFLOW_TOOLS, type CapabilityCatalog, type NodeDefinition, type NodeView, type ProjectSummary, type TaskView } from '../shared/types';

export type DraftNode = Omit<NodeDefinition, 'revision'> & { revision?: number };
type NodeProject = Pick<ProjectSummary, 'name' | 'root'>;

type CapabilitiesProps = { node: DraftNode; catalog?: CapabilityCatalog | null; catalogError?: string; loading?: boolean; onChange: (patch: Partial<DraftNode>) => void; onReload?: () => void; comfy?: boolean; hideReasoningDescription?: boolean; modelSource?: string };
const toolLabels: Record<typeof WORKFLOW_TOOLS[number], string> = { get_comfy_workflow: '读取 Comfy 工作流', apply_comfy_workflow: '修改 Comfy 工作流', restore_comfy_workflow: '恢复 Comfy 工作流', inspect_comfy_nodes: '查询 Comfy 节点', run_comfy_workflow: '运行 Comfy 工作流', get_comfy_run: '读取 Comfy 运行', stop_comfy_run: '停止 Comfy 运行', get_project_context: '读取项目上下文', handoff: '交接任务', complete_task: '完成任务', update_workflow: '修改工作流', send_message: '发送节点消息', get_delivery: '查询消息投递', read_history: '读取会话历史', request_review: '向用户提问', get_review: '查询用户回答', search_project_items: '搜索项目工作项', get_project_item: '读取项目工作项', update_project_item: '维护项目工作项' };
const configurableTools = WORKFLOW_TOOLS.filter(tool => tool !== 'handoff' && tool !== 'send_message');

export function CapabilityFields({ node, catalog, catalogError, loading, onChange, onReload, comfy = false, hideReasoningDescription, modelSource }: CapabilitiesProps) {
  return <><PersonalCapabilityFields node={{ ...node, model: node.model ?? null, skills: node.skills ?? [], plugins: node.plugins ?? [] }} catalog={catalog} catalogError={catalogError}
    loading={loading} onChange={onChange} onReload={onReload} hideReasoningDescription={hideReasoningDescription} modelSource={modelSource} />
    <fieldset className="tools-field"><legend>节点协作工具</legend>
      <div className="capability-list">{configurableTools.filter(tool => comfy || !(COMFY_TOOLS as readonly string[]).includes(tool)).map(tool => <label key={tool} className="tool-choice"><input type="checkbox" aria-label={tool} checked={node.tools.includes(tool)} onChange={event => onChange({ tools: event.target.checked ? [...node.tools, tool] : node.tools.filter(selected => selected !== tool) })} /><span><strong>{toolLabels[tool]}</strong><small>{tool}</small></span></label>)}</div>
    </fieldset>
  </>;
}

export function nodeConfigModel(node: NodeView, tasks: TaskView[], draft: DraftNode = node) {
  return draft.model ?? (node.threadId ? tasks.findLast(task => task.nodeId === node.id && task.threadId === node.threadId && task.provenance?.actualModel)?.provenance?.actualModel : null) ?? null;
}

export function nodeConfigLockReason(nodeId: string, tasks: TaskView[]) {
  return tasks.some(task => task.nodeId === nodeId && task.status === 'needs_reconciliation')
    ? '节点有状态待确认的任务，请到「会话」核对并处理后自动保存配置；可继续编辑。'
    : tasks.some(task => task.nodeId === nodeId && task.status === 'waiting_review')
      ? '节点有等待人工核对的任务，请先处理核对或取消等待任务后自动保存配置；可继续编辑。'
    : tasks.some(task => task.nodeId === nodeId && ['running', 'paused', 'queued', 'waiting_source'].includes(task.status))
      ? '节点仍有正在运行或待处理的任务，任务结束或处理完成后自动保存配置；可继续编辑。' : null;
}

function NodeProjectLocation({ project }: { project: NodeProject }) {
  return <dl className="node-project-location">
    <dt>所属项目</dt><dd>{project.name}</dd>
    <dt>工作目录</dt><dd><code>{project.root}</code></dd>
  </dl>;
}

export function NodeConfig({ project, node, draft: editedDraft, tasks, saving, saveFailed, saveError, onRetry, onDraftChange, catalog, catalogError, loading, onReload, comfy }: { project: NodeProject; node: NodeView; draft?: DraftNode; tasks: TaskView[]; saving: boolean; saveFailed: boolean; saveError?: string; onRetry(): void; onDraftChange: (draft: DraftNode | null) => void; catalog?: CapabilityCatalog | null; catalogError?: string; loading?: boolean; onReload?: () => void; comfy?: boolean }) {
  const draft = editedDraft ?? node, dirty = !!editedDraft;
  const model = nodeConfigModel(node, tasks, draft);
  const stale = draft.revision !== node.revision, lockReason = nodeConfigLockReason(node.id, tasks);
  const nameErrorId = useId();
  const invalidName = dirty && !draft.name.trim();
  const status = !dirty || invalidName || saveFailed ? null : saving ? '自动保存中…' : !model ? '请选择模型' : stale ? '配置已变化，当前修改尚未保存' : lockReason ? null : '等待自动保存…';
  function change(patch: Partial<DraftNode>) { onDraftChange({ ...draft, model, ...patch }); }
  return <form className="form-stack node-settings-form node-config" onSubmit={event => event.preventDefault()}>
    {lockReason && <div className="inline-warning" role="status">{dirty && <strong>待保存　</strong>}{lockReason}</div>}
    {stale && <div className="inline-warning">节点配置已更新。<button type="button" className="text-button" onClick={() => onDraftChange(null)}>载入最新配置</button></div>}
    <div className="form-stack node-role-fields">
      <label className="node-name-field">
        <span className="field-label">节点名称</span>
        <input required maxLength={80} value={draft.name} onChange={event => change({ name: event.target.value })}
          aria-label={invalidName ? '节点名称' : undefined} aria-invalid={invalidName || undefined} aria-describedby={invalidName ? nameErrorId : undefined} />
        {invalidName && <span id={nameErrorId} className="project-create-error" role="alert">请填写节点名称。</span>}
      </label>
      <label>职责与指令<textarea aria-label="职责与指令" rows={5} value={draft.instructions} onChange={e => change({ instructions: e.target.value })} /></label>
    </div>
    <div className="node-ability-fields">
      <CapabilityFields comfy={comfy} node={{ ...draft, model }} catalog={catalog} catalogError={catalogError} loading={loading} onChange={change} onReload={onReload}
        modelSource={draft.model ? '节点配置' : '当前会话回执'} hideReasoningDescription />
    </div>
    <NodeProjectLocation project={project} />
    <div className={status ? 'config-actions' : 'visually-hidden'}><span className="field-note" role="status">{status}</span></div>
    {saveFailed && <p className="inline-warning" role="alert">节点配置尚未保存。{saveError && <span className="node-config-error">{saveError}</span>}<button type="button" className="text-button" onClick={onRetry}>重试自动保存</button></p>}
  </form>;
}

export function NewNodeForm({ project, position, relatedName, catalog, catalogError, loading, busy, creating = false, error, onReload, onCancel, onSave, comfy }: { project: NodeProject; position: NodeDefinition['position']; relatedName?: string; comfy?: boolean; catalog: CapabilityCatalog | null; catalogError?: string; loading: boolean; busy: boolean; creating?: boolean; error: string | null; onReload: () => void; onCancel: () => void; onSave: (node: DraftNode, condition: string) => Promise<void> }) {
  const [draft, setDraft] = useState<DraftNode>(() => ({ id: crypto.randomUUID(), name: '', instructions: '根据用户消息完成工作，按需要使用已配置的能力。', position, revision: 0, tools: ['get_project_context', 'complete_task', 'update_workflow', 'request_review', 'get_review', 'search_project_items', 'get_project_item', 'update_project_item'], resultSchema: {}, model: null, skills: [], plugins: [] }));
  const [condition, setCondition] = useState('');
  const submit = useRef<HTMLButtonElement>(null);
  const failure = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (error && !creating) (submit.current?.disabled ? failure.current : submit.current)?.focus({ preventScroll: true });
  }, [error, creating]);
  function change(patch: Partial<DraftNode>) { setDraft(current => ({ ...current, ...patch })); }
  const canCreate = !busy && !creating && !!draft.name.trim();
  return <form className="node-settings-form node-create-form" aria-busy={creating} onSubmit={event => {
    event.preventDefault();
    if (canCreate) void onSave({ ...draft, model: draft.model ?? null }, condition);
  }}>
    <div className="node-create-scroll">
      <fieldset className="form-stack node-create-fields" aria-label="节点字段" disabled={creating}>
        <div className="form-stack node-role-fields">
          <label>节点名称<input autoFocus required maxLength={80} placeholder="给这个会话起一个名字" value={draft.name} onChange={e => change({ name: e.target.value })} /></label>
          <label>职责与指令<textarea aria-label="职责与指令" rows={3} value={draft.instructions} onChange={e => change({ instructions: e.target.value })} /></label>
        </div>
        <div className="node-ability-fields">
          <CapabilityFields comfy={comfy} node={draft} catalog={catalog} catalogError={catalogError} loading={loading} onChange={change} onReload={onReload} modelSource="Codex 模型目录" />
        </div>
        {relatedName && <label>关联条件 <span className="field-note">从「{relatedName}」到这个节点</span><textarea aria-label="关联条件" rows={3} placeholder="例如：成果需要独立审查时，交给此节点" value={condition} onChange={e => setCondition(e.target.value)} /><span className="field-note">保存条件说明，条件如何参与自动选择将在后续确定。</span></label>}
        <NodeProjectLocation project={project} />
      </fieldset>
    </div>
    <div className="node-create-footer">
      {error && <p ref={failure} className="inline-error node-create-error" role="alert" tabIndex={-1}>{error}</p>}
      <div className="modal-actions">
        <button className="button secondary" type="button" disabled={creating} onClick={onCancel}>取消</button>
        <button ref={submit} className="button primary" type="submit" disabled={!canCreate}>{creating ? '创建中…' : relatedName ? '创建关联节点' : '创建节点'}</button>
      </div>
    </div>
  </form>;
}
