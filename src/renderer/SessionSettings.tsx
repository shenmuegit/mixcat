import { useId } from 'react';
import { COMFY_TOOLS } from '../shared/comfy';
import {
  SESSION_TOOLS,
  type CapabilityCatalog,
  type HumanReviewView,
  type PendingNativeRequest,
  type ProjectSummary,
  type SessionDefinition,
  type SessionTool,
  type SessionView,
  type TaskView,
} from '../shared/types';
import { PersonalCapabilityFields } from './PersonalCapabilityFields';

export type DraftSession = Omit<SessionDefinition, 'revision' | 'createdAt' | 'updatedAt'> & { revision?: number };
type SessionProject = Pick<ProjectSummary, 'name' | 'root'> & Partial<Pick<ProjectSummary, 'mode' | 'template'>>;

const configurableTools: readonly SessionTool[] = [...SESSION_TOOLS, ...COMFY_TOOLS];

const toolLabels: Record<SessionTool, string> = {
  get_comfy_workflow: '读取 Comfy 工作流',
  apply_comfy_workflow: '修改 Comfy 工作流',
  restore_comfy_workflow: '恢复 Comfy 工作流',
  inspect_comfy_nodes: '查询 Comfy 节点',
  run_comfy_workflow: '运行 Comfy 工作流',
  get_comfy_run: '读取 Comfy 运行',
  stop_comfy_run: '停止 Comfy 运行',
  get_project_context: '读取项目上下文',
  read_history: '读取会话历史',
  request_review: '提交核对或向用户提问',
  get_review: '查询核对或回答结果',
  search_project_items: '搜索项目工作项',
  get_project_item: '读取项目工作项',
  update_project_item: '维护项目工作项',
};

const ACTIVE_SESSION_STATUSES = new Set(['starting', 'running', 'pausing', 'resuming', 'queued']);
const UNFINISHED_TASK_STATUSES = new Set(['queued', 'running', 'paused', 'waiting_review', 'needs_reconciliation']);

export function defaultSessionTools(comfy = false): SessionTool[] {
  return comfy ? [...SESSION_TOOLS, ...COMFY_TOOLS] : [...SESSION_TOOLS];
}

export function defaultIssueSessionName(issue: { number: number; title: string }): string {
  const raw = `I-${issue.number} ${issue.title}`.trim();
  let slice = raw.slice(0, 80);
  if (slice.length === 80 && slice.charCodeAt(79) >= 0xD800 && slice.charCodeAt(79) <= 0xDBFF) slice = slice.slice(0, 79);
  const bounded = slice.trim();
  return bounded || `I-${issue.number}`;
}

export function CapabilityFields({
  session,
  catalog,
  catalogError,
  loading,
  onChange,
  onReload,
  comfy = false,
  hideReasoningDescription,
  modelSource,
}: {
  session: DraftSession;
  catalog?: CapabilityCatalog | null;
  catalogError?: string;
  loading?: boolean;
  onChange: (patch: Partial<DraftSession>) => void;
  onReload?: () => void;
  comfy?: boolean;
  hideReasoningDescription?: boolean;
  modelSource?: string;
}) {
  const allowComfy = comfy || session.kind === 'comfy';
  return <>
    <PersonalCapabilityFields
      node={{ ...session, model: session.model ?? null, skills: session.skills ?? [], plugins: session.plugins ?? [] }}
      catalog={catalog}
      catalogError={catalogError}
      loading={loading}
      onChange={onChange}
      onReload={onReload}
      hideReasoningDescription={hideReasoningDescription}
      modelSource={modelSource}
    />
    <fieldset className="tools-field">
      <legend>会话工具</legend>
      <div className="capability-list">
        {configurableTools.filter(tool => allowComfy || !(COMFY_TOOLS as readonly string[]).includes(tool)).map(tool => (
          <label key={tool} className="tool-choice">
            <input
              type="checkbox"
              aria-label={tool}
              checked={session.tools.includes(tool)}
              onChange={event => onChange({
                tools: event.target.checked
                  ? [...session.tools, tool]
                  : session.tools.filter(selected => selected !== tool),
              })}
            />
            <span><strong>{toolLabels[tool]}</strong><small>{tool}</small></span>
          </label>
        ))}
      </div>
    </fieldset>
  </>;
}

export function sessionConfigModel(
  session: Pick<SessionView, 'id' | 'model' | 'nativeThreadId'>,
  tasks: readonly TaskView[],
  draft: Pick<DraftSession, 'model'> = session,
) {
  return draft.model ?? (session.nativeThreadId
    ? tasks.findLast(task => task.sessionId === session.id && task.nativeThreadId === session.nativeThreadId && task.provenance?.actualModel)?.provenance?.actualModel
    : null) ?? null;
}

export function sessionHasActiveWork(
  session: Pick<SessionView, 'id' | 'status'>,
  tasks: readonly TaskView[],
  humanReviews: readonly HumanReviewView[] = [],
  requests: readonly PendingNativeRequest[] = [],
): boolean {
  if (ACTIVE_SESSION_STATUSES.has(session.status)) return true;
  if (tasks.some(task => task.sessionId === session.id && UNFINISHED_TASK_STATUSES.has(task.status))) return true;
  if (humanReviews.some(review => review.sessionId === session.id && review.status === 'pending')) return true;
  return requests.some(request => request.sessionId === session.id);
}

export function sessionConfigLockReason(
  session: Pick<SessionView, 'id' | 'status'>,
  tasks: readonly TaskView[],
  humanReviews: readonly HumanReviewView[] = [],
  requests: readonly PendingNativeRequest[] = [],
): string | null {
  if (tasks.some(task => task.sessionId === session.id && task.status === 'needs_reconciliation')) {
    return '会话有状态待确认的任务，请到「会话」核对并处理后自动保存配置；可继续编辑。';
  }
  if (
    tasks.some(task => task.sessionId === session.id && task.status === 'waiting_review')
    || humanReviews.some(review => review.sessionId === session.id && review.status === 'pending')
  ) {
    return '会话有等待人工核对的任务，请先处理核对或取消等待任务后自动保存配置；可继续编辑。';
  }
  if (sessionHasActiveWork(session, tasks, humanReviews, requests)) {
    return '会话仍有正在运行或待处理的任务，任务结束或停止后自动保存配置；可继续编辑。';
  }
  return null;
}

function SessionProjectLocation({ project }: { project: SessionProject }) {
  return <dl className="node-project-location">
    <dt>所属项目</dt><dd>{project.name}</dd>
    <dt>工作目录</dt><dd><code>{project.root}</code></dd>
  </dl>;
}

export function SessionConfig({
  project,
  session,
  draft: editedDraft,
  tasks,
  humanReviews = [],
  requests = [],
  saving,
  saveFailed,
  saveError,
  onRetry,
  onDraftChange,
  catalog,
  catalogError,
  loading,
  onReload,
  comfy,
  draftOnly = false,
}: {
  project: SessionProject;
  session: SessionView;
  draft?: DraftSession;
  tasks: readonly TaskView[];
  humanReviews?: readonly HumanReviewView[];
  requests?: readonly PendingNativeRequest[];
  saving: boolean;
  saveFailed: boolean;
  saveError?: string;
  onRetry(): void;
  onDraftChange: (draft: DraftSession | null) => void;
  catalog?: CapabilityCatalog | null;
  catalogError?: string;
  loading?: boolean;
  onReload?: () => void;
  comfy?: boolean;
  draftOnly?: boolean;
}) {
  const draft = editedDraft ?? session;
  const dirty = !!editedDraft;
  const model = sessionConfigModel(session, tasks, draft);
  const stale = !draftOnly && draft.revision !== session.revision;
  const lockReason = draftOnly ? null : sessionConfigLockReason(session, tasks, humanReviews, requests);
  const nameErrorId = useId();
  const invalidName = dirty && !draft.name.trim();
  const status = !dirty || invalidName || saveFailed
    ? null
    : draftOnly
      ? '将在发送首条消息时应用此配置'
      : saving
        ? '自动保存中…'
        : stale
          ? '配置已变化，当前修改尚未保存'
          : lockReason
            ? null
            : '等待自动保存…';

  function change(patch: Partial<DraftSession>) {
    onDraftChange({ ...draft, model, ...patch });
  }

  return <form className="form-stack node-settings-form node-config" onSubmit={event => event.preventDefault()}>
    {lockReason && <div className="inline-warning" role="status">{dirty && <strong>待保存　</strong>}{lockReason}</div>}
    {stale && <div className="inline-warning">会话配置已更新。<button type="button" className="text-button" onClick={() => onDraftChange(null)}>载入最新配置</button></div>}
    <div className="form-stack node-role-fields">
      <label className="node-name-field">
        <span className="field-label">会话名称</span>
        <input
          required
          maxLength={80}
          value={draft.name}
          onChange={event => change({ name: event.target.value })}
          aria-label={invalidName ? '会话名称' : undefined}
          aria-invalid={invalidName || undefined}
          aria-describedby={invalidName ? nameErrorId : undefined}
        />
        {invalidName && <span id={nameErrorId} className="project-create-error" role="alert">请填写会话名称。</span>}
      </label>
      <label>职责与指令<textarea aria-label="职责与指令" rows={5} value={draft.instructions} onChange={event => change({ instructions: event.target.value })} /></label>
    </div>
    <div className="node-ability-fields">
      <CapabilityFields
        comfy={comfy}
        session={{ ...draft, model }}
        catalog={catalog}
        catalogError={catalogError}
        loading={loading}
        onChange={change}
        onReload={onReload}
        modelSource={draft.model ? '会话配置' : '当前会话回执'}
        hideReasoningDescription
      />
    </div>
    <SessionProjectLocation project={project} />
    <div className={status ? 'config-actions' : 'visually-hidden'}><span className="field-note" role="status">{status}</span></div>
    {saveFailed && <p className="inline-warning" role="alert">会话配置尚未保存。{saveError && <span className="node-config-error">{saveError}</span>}<button type="button" className="text-button" onClick={onRetry}>重试自动保存</button></p>}
  </form>;
}
