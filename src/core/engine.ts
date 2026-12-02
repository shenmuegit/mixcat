import { isFeedCommand } from './feed.js';
import { FeedEngine } from './feed-runtime.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { WORKFLOW_TOOLS, type AppCommand, type AppReply, type AppSnapshot, type AppUpdate, type CodexPort, type McpCallContext, type McpGateway, type McpIdentity, type NativeClientOptions, type NativeEvent, type NativeInput, type NodeDefinition, type PendingNativeRequest, type ProjectSnapshot, type RuntimeStatus, type WorkflowEdge, type WorkflowTool } from '../shared/types.js';
import { createCodexClient } from './codex.js';
import { createNativeRuntime, type NativeRuntimeHandle } from './native-runtime.js';
import { startMcpGateway } from './mcp.js';
import { ensureProjectDirectory, insideProject, projectDirectory } from './paths.js';
import { completeProjectDeletion, prepareProjectDeletion, projectDeletionContains, readProjectDeletions, rollBackProjectDeletion, stageOrDeferProjectDeletion, type ProjectDeletion } from './project-deletion.js';
import { ProjectStore } from './store.js';
import { NotesStore } from './notes.js';
import type { ProjectState, StoredHumanReview, StoredNode, StoredTask } from './model.js';
import { addConversation, confirmSteeredMessage, contentText, nativeItem, recordContinuation, recordInput, recordNativePlanUpdate, steeredTaskForItem } from './history.js';
import { ensureSelectedPlugins, loadCapabilityCatalog, loadModels, loadRuntimeCapabilities } from './catalog.js';
import { classifyNativeRequest, NATIVE_REQUEST_UNAVAILABLE } from '../shared/native-requests.js';
import { validateNativeResponse } from './native-responses.js';
import { executionProvenance } from './provenance.js';
import { SharedAccount } from './account.js';
import { applyItemMutation, assertItemMaterials, captureItemMaterials, captureWorkContext, observeDocumentChanges, queryProjectItems, readProjectItem, usesLegacyDocumentName } from './project-items.js';
import { commitDocument, hasPendingDocumentChange, requireSettledDocumentChange } from './project-documents.js';
import { MANAGEMENT_TOOLS, type ItemActor, type ItemMutation } from '../shared/project-items.js';
import type { EdgeAnchor, EdgeLayout, MessageReceipt, ModelCapability, ProjectSummary, ReviewReceipt, SendMessageInput, WorkflowEditInput, WorkflowEditReceipt, WorkflowGroup } from '../shared/types.js';
import { deliveryView, findMessageReceipt, findWorkflowReceipt, hasReceiptCall, humanReviewView, messageSummary, parseMessageInput, parseWorkflowEdit, projectContext, projectSummary, readConversationPage, WorkflowError } from './collaboration.js';
import { messageAttachmentInput, prepareMessageAttachments, taskAttachments, validateReviewMaterials, validateReviewOwnMaterials } from './message-files.js';
import { findReviewReceipt, hashReviewBundle, parseReviewSubmission, reconcileReviewTasks, reviewDependencies, reviewGate, reviewReceipt, validateReviewPolicy } from './reviews.js';
import { createWebProductReviewPolicy, createWebProductTemplate, initializeWebProductFiles, questionInstructions } from './web-product.js';
import { bindPlanningThread, PlanningBindingSkippedError } from './planning.js';
import { loadHostMcpServers } from './host-mcp.js';
import { createComfyTemplate } from './comfy-template.js';
import { COMFY_TOOLS, COMFY_READ_TOOLS, type ComfyHostPort, type ComfyActor, type ComfyTool } from '../shared/comfy.js';
import { comfyInstructions } from './comfy-tools.js';
import { captureComfyRequest } from './comfy-capture.js';
import { BUILTIN_TEMPLATES, isProjectTemplate } from '../shared/templates.js';
import { createWorkflowTemplate } from './workflow-templates.js';
import { selectWorkflowCapabilities } from './workflow-capabilities.js';
import { capabilityReady, normalizeTemplateSetupProgress, templateCapabilitySettled, inspectTemplateSetup, installTemplateCapability, setupDecisionReady } from './template-setup.js';
import { installTemplateSkill } from './template-skill-install.js';
import type { BuiltinTemplateId } from '../shared/templates.js';
import { arrangeWorkflow } from '../shared/workflow-layout.js';
import { workflowDefaultReasoningEffort } from '../shared/reasoning.js';

const now = () => new Date().toISOString();
// React Flow measures the stock template cards, without a selected model, at this size.
const templateCardSize = { width: 215, height: 135 };
const retryInstruction = '用户已核对上次执行，请先检查已有成果，再继续；避免重复外部操作。';
const summarySchema = { type: 'object', properties: { summary: { type: 'string', minLength: 1 } }, required: ['summary'] };
const reviewSchema = { type: 'object', properties: { summary: { type: 'string', minLength: 1 }, verdict: { enum: ['approved', 'changes_requested', 'uncertain'] } }, required: ['summary', 'verdict'] };
function text(value: unknown, name: string, limit = 20000): string {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || value.includes('\0')) throw new Error(`${name}不能为空，且不能超过 ${limit} 个字符。`);
  return value.trim();
}
function validatePosition(value: any): NodeDefinition['position'] {
  const x = value?.x, y = value?.y;
  if (![x, y].every(n => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) < 100000)) throw new Error('节点位置不正确。');
  return { x, y };
}
function validateEdgeLayout(value: EdgeLayout): EdgeLayout {
  if (!value || !Number.isSafeInteger(value.revision) || value.revision < 0) throw new Error('连线布局版本不正确。');
  const anchor = (item: EdgeAnchor | undefined): EdgeAnchor | undefined => {
    if (item === undefined) return undefined;
    if (!item || !['top', 'right', 'bottom', 'left'].includes(item.side) || typeof item.offset !== 'number' || !Number.isFinite(item.offset) || item.offset < 0 || item.offset > 1) throw new Error('连线连接点不正确。');
    return { side: item.side, offset: item.offset };
  };
  if (value.bends !== undefined && (!Array.isArray(value.bends) || value.bends.length > 128)) throw new Error('连线折点不正确，最多支持 128 个折点。');
  if (value.route !== undefined) {
    if (!value.route || !Array.isArray(value.route.points) || value.route.points.length < 2 || value.route.points.length > 128 || !value.source || !value.target) throw new Error('自动连线走线不正确。');
    const points = value.route.points.map(validatePosition), label = validatePosition(value.route.label);
    for (let i = 1; i < points.length; i++) if (Math.abs(points[i].x - points[i - 1].x) > .01 && Math.abs(points[i].y - points[i - 1].y) > .01) throw new Error('自动连线必须使用正交走线。');
    return { revision: value.revision, source: anchor(value.source), target: anchor(value.target), route: { points, label } };
  }
  return { revision: value.revision, source: anchor(value.source), target: anchor(value.target), ...(value.controlOffset !== undefined ? { controlOffset: validatePosition(value.controlOffset) } : value.bends?.length ? { bends: value.bends.map(validatePosition) } : {}) };
}
function validateNode(value: any): NodeDefinition {
  if (!value || typeof value !== 'object' || !/^[a-zA-Z0-9_-]{1,100}$/.test(value.id)) throw new Error('节点标识不正确。');
  if (!Array.isArray(value.tools) || value.tools.some((t: unknown) => !WORKFLOW_TOOLS.includes(t as WorkflowTool))) throw new Error('节点工具配置不正确。');
  if (typeof value.instructions !== 'string' || value.instructions.includes('\0')) throw new Error('节点职责必须是文本。');
  if (value.planId !== undefined && (typeof value.planId !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/.test(value.planId))) throw new Error('计划标识只能包含字母、数字、下划线、点和连字符。');
  const selections = (key: 'skills' | 'plugins', identifier: 'path' | 'id') => {
    const items = value[key] ?? [];
    if (!Array.isArray(items) || items.some((item: any) => !item || typeof item.name !== 'string' || !item.name.trim() || typeof item[identifier] !== 'string' || !item[identifier].trim())) throw new Error('节点能力选择不正确。');
    return items.map((item: any) => ({ name: item.name, [identifier]: item[identifier] }));
  };
  return { id: value.id, name: text(value.name, '节点名称', 80), instructions: value.instructions, tools: [...new Set<WorkflowTool>(value.tools)], resultSchema: {}, position: validatePosition(value.position), revision: Number(value.revision) || 0,
    model: value.model == null || value.model === '' ? null : text(value.model, '模型', 200), reasoningEffort: value.reasoningEffort == null || value.reasoningEffort === '' ? null : text(value.reasoningEffort, '思考强度', 200), skills: selections('skills', 'path') as NodeDefinition['skills'], plugins: selections('plugins', 'id') as NodeDefinition['plugins'], ...(value.planId ? { planId: value.planId } : {}) };
}
function defaultNodes(): StoredNode[] {
  return [
    { id: 'plan', name: '规划', instructions: '澄清项目目标，提出可执行的工作要求。查询项目节点后，自主选择合适节点并交接。必要时可以增加一个职责明确的节点。', tools: ['get_project_context', 'handoff', 'update_workflow'], resultSchema: summarySchema, position: { x: 60, y: 160 } },
    { id: 'implement', name: '执行', instructions: '根据收到的任务完成成果。保留需求、证据和未完成项，查询节点目录，自主选择验证或审查节点交接。收到反馈时修改成果后再次交接。', tools: ['get_project_context', 'handoff'], resultSchema: summarySchema, position: { x: 380, y: 160 } },
    { id: 'review', name: '审查', instructions: '独立审查收到的成果。发现问题时向适合的节点交接具体反馈；确认目标和验收条件满足后调用 complete_task。不要把未验证内容写成已通过；无法判断时标记 blocked。', tools: ['get_project_context', 'handoff', 'complete_task'], resultSchema: reviewSchema, position: { x: 700, y: 160 } },
  ].map(n => ({ ...n, tools: [...n.tools, 'request_review', 'get_review', ...MANAGEMENT_TOOLS] as WorkflowTool[], revision: 1, threads: {}, status: 'idle' }));
}
interface Runtime extends NativeRuntimeHandle { projectId: string; mode: 'codex' | 'demo'; closePromise?: Promise<void>; closeFailed?: boolean; unboundHooks?: NativeEvent[]; toolCatalogs?: Map<string, string>; freshThreads?: Set<string>; }
export interface EngineOptions { workbenchRoot: string; executable: string; accountRoot?: string; nativeFactory?: (options: NativeClientOptions) => CodexPort; accountFactory?: (options: NativeClientOptions) => CodexPort; comfyHost?: ComfyHostPort; installTemplateSkill?: typeof installTemplateSkill; }

export class WorkflowEngine {
  private notes?: NotesStore;
  private stores = new Map<string, ProjectStore>();
  private states = new Map<string, ProjectState>();
  private unavailable = new Map<string, ProjectSummary>();
  private runtimes = new Map<string, Runtime>();
  private projectCreations = new Map<string, Promise<AppReply>>();
  private templateSetups = new Map<string, Promise<AppReply>>();
  private ownedRuntimes = new Set<Runtime>();
  private connectingRuntimes = new Map<string, { mode: 'codex' | 'demo'; promise: Promise<Runtime> }>();
  private identities = new Map<string, McpIdentity>();
  private requests = new Map<string, PendingNativeRequest>();
  private listeners = new Set<(snapshot: AppUpdate) => void>();
  private pumping = new Set<string>();
  private admissions = new Map<string, Promise<AppReply>>();
  private stopEpochs = new Map<string, number>();
  private gateway!: McpGateway;
  private selectedId: string | undefined;
  private deletingProjects = new Set<string>();
  private pendingProjectDeletions = new Map<string, ProjectDeletion>();
  private resettingProjects = new Set<string>();
  private closed = false;
  private closePromise: Promise<void> | undefined;
  private closeFailed = false;
  private closeSaved = new Set<string>();
  private gatewayClosed = false;
  private notifyTimer: ReturnType<typeof setTimeout> | undefined;
  private generation = Date.now();
  private revision = 0;
  private broadcast: AppSnapshot | null = null;
  private catalogPath = '';
  private storageErrors = new Map<string, string>();
  private streamTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private storageFailure(projectId: string, error: unknown) {
    this.storageErrors.set(projectId, '保存失败：' + String(error) + '。请修复存储后重启并核对原生历史；当前项目已停止派发。');
    this.emit();
  }
  private requireStorage(projectId: string) { const error = this.storageErrors.get(projectId); if (error) throw new Error(error); }
  private detached(projectId: string, operation: Promise<unknown>) {
    void operation.catch(error => this.storageFailure(projectId, error));
  }
  private interruptUncertain(state: ProjectState, task: StoredTask, turnId = task.turnId) {
    if (task.steering) return;
    const runtime = this.runtimes.get(state.project.id);
    if (!runtime?.status.connected || !task.threadId || !turnId) return;
    // Storage cannot confirm a control transition; only request native interruption.
    this.detached(state.project.id, Promise.resolve().then(() => runtime.client.rpc('turn/interrupt', { threadId: task.threadId, turnId })));
  }
  private stream(state: ProjectState) {
    const id = state.project.id;
    if (!this.streamTimers.has(id)) this.streamTimers.set(id, setTimeout(() => {
      this.streamTimers.delete(id);
      try { this.persist(state); } catch (error) { this.storageFailure(id, error); }
    }, 50));
  }
  private clearStream(id: string) { clearTimeout(this.streamTimers.get(id)); this.streamTimers.delete(id); }
  readonly feed: FeedEngine;
  subscribeFeed(listener: Parameters<FeedEngine['subscribe']>[0]) { return this.feed.subscribe(listener); }
  reconcileFeedSchedules() { this.feed.reconcileSchedules(); }
  private account: SharedAccount;
  private accountReady = false;
  constructor(private options: EngineOptions) { this.account = new SharedAccount(options.accountRoot ? ensureProjectDirectory(options.accountRoot) : options.workbenchRoot, options.executable, () => {
    const ready = this.account.status.authenticated, becameReady = ready && !this.accountReady;
    this.accountReady = ready; this.emit();
    if (becameReady) queueMicrotask(() => { this.feed.wake(); for (const id of this.states.keys()) void this.pump(id); });
  }, options.accountFactory ?? options.nativeFactory ?? createCodexClient);
    this.feed = new FeedEngine({ account: this.account, executable: options.executable, nativeFactory: options.nativeFactory });
  }

  async init() {
    this.options.workbenchRoot = ensureProjectDirectory(this.options.workbenchRoot);
    await this.feed.init(this.options.workbenchRoot);
    this.catalogPath = insideProject(this.options.workbenchRoot, join(projectDirectory(this.options.workbenchRoot, '.runtime', 'client'), 'projects.json'));
    const roots: unknown = existsSync(this.catalogPath) ? JSON.parse(readFileSync(this.catalogPath, 'utf8')) : [];
    if (!Array.isArray(roots)) throw new Error('项目索引格式损坏。');
    for (const record of readProjectDeletions(this.options.workbenchRoot, this.options.accountRoot)) {
      if (roots.some(path => String(path).toLowerCase() === record.project.root.toLowerCase())) {
        try { rollBackProjectDeletion(this.options.workbenchRoot, record); }
        catch (error) { this.deletionUnavailable(record.project, error); }
      } else {
        try { this.finishProjectDeletion(record, roots.map(String)); }
        catch { /* The deletion remains in the project list with its error and can be retried. */ }
      }
    }
    if (roots.length) {
      for (const root of roots) {
        const path = String(root); let store: ProjectStore | undefined;
        if ([...this.states.values()].some(state => state.project.root.toLowerCase() === path.toLowerCase())) continue;
        if ([...this.unavailable.values()].some(project => project.root.toLowerCase() === path.toLowerCase())) continue;
        try {
          store = new ProjectStore(path); store.claim();
          const state = store.read();
          if (!state) throw new Error('项目状态缺失，请核对目录后重试。');
          this.recoverState(state); store.save(state);
          this.stores.set(state.project.id, store); this.states.set(state.project.id, state);
        } catch (error) {
          store?.close();
          const id = `unavailable-${createHash('sha256').update(path.toLowerCase()).digest('hex').slice(0, 24)}`;
          this.unavailable.set(id, { id, root: path, name: basename(path) || path, status: 'blocked', mode: 'codex', updatedAt: '', unavailable: error instanceof Error ? error.message : String(error) });
        }
      }
    }
    this.gateway = await startMcpGateway({ resolveIdentity: token => this.identities.get(token), invoke: (name, args, context) => this.invokeTool(name, args, context) });
    for (const state of this.states.values()) this.alignLegacyDocumentNames(state);
  }
  async restoreAccount() { await this.account.restore(); this.feed.wake(); await Promise.all([...this.states.keys()].map(id => this.pump(id))); }
  discardUnopenedAccountLogin(requestId: string) { return this.account.discardUnopenedLogin(requestId); }
  subscribe(listener: (snapshot: AppUpdate) => void) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  private state(id: string) { const state = this.states.get(id); if (!state) throw new Error('找不到项目。'); return state; }
  private recoverState(state: ProjectState) {
    const uncertain = state.tasks.filter(t => t.status === 'running' || t.status === 'needs_reconciliation' || (t.status === 'queued' && (t.turnId || t.previousTurnIds?.length)));
    if (uncertain.length) {
      for (const task of uncertain) {
        task.status = 'needs_reconciliation';
        if (task.steering) {
          task.steering = 'unknown'; task.error = '引导结果尚未确认，请核对原生记录。';
          recordInput(state, task).status = 'needs_reconciliation';
        }
        else task.error = '应用曾退出或连接中断，请先核对原生会话，再明确重试。';
      }
      for (const h of state.handoffs) if (h.status === 'waiting_source') h.status = 'needs_reconciliation';
      this.activity(state, null, null, 'recovery', '发现未确认执行，已停止自动派发。');
    }
    for (const node of state.nodes) {
      const paused = node.status === 'paused' || state.tasks.some(task => task.nodeId === node.id && task.status === 'paused');
      if (this.nodeNeedsReconciliation(state, node.id, paused)) node.status = 'blocked';
      else if (paused) node.status = 'paused';
      else if (['starting', 'running', 'pausing', 'resuming'].includes(node.status ?? '')) node.status = 'idle';
    }
    this.updateStatus(state);
  }
  private persist(state: ProjectState) { this.requireStorage(state.project.id); this.clearStream(state.project.id); this.updateStatus(state); state.project.updatedAt = now(); try { this.stores.get(state.project.id)!.save(state); } catch (error) { this.storageFailure(state.project.id, error); throw error; } this.emit(); }
  private commit(state: ProjectState, update: (draft: ProjectState) => void, publish = true): void {
    if (this.deletingProjects.has(state.project.id) || this.resettingProjects.has(state.project.id) || this.states.get(state.project.id) !== state) throw new Error('项目正在删除、重置或已经移除。');
    this.requireStorage(state.project.id);
    const draft = structuredClone(state);
    update(draft); this.updateStatus(draft); draft.project.updatedAt = now();
    this.stores.get(state.project.id)!.save(draft);
    // Dispatch keeps these objects across native RPC awaits.
    draft.tasks = draft.tasks.map(next => { const active = state.tasks.find(task => task.id === next.id); return active ? Object.assign(active, next) : next; });
    draft.nodes = draft.nodes.map(next => {
      const active = state.nodes.find(node => node.id === next.id);
      if (active && !Object.hasOwn(next, 'planId')) delete active.planId;
      return active ? Object.assign(active, next) : next;
    });
    const edgesChanged = !isDeepStrictEqual(state.edges, draft.edges);
    this.clearStream(state.project.id); Object.assign(state, draft);
    if (edgesChanged) for (const identity of this.identities.values()) if (identity.projectId === state.project.id) this.bindEdges(state, identity);
    if (publish) this.emit();
  }
  private activity(state: ProjectState, nodeId: string | null, taskId: string | null, kind: string, content: string) {
    state.activities.push({ id: (state.activities.at(-1)?.id ?? 0) + 1, nodeId, taskId, kind, text: content, createdAt: now() });
  }
  private emit() {
    if (this.closed || this.notifyTimer) return;
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = undefined; const snapshot = this.snapshot(), previous = this.broadcast;
      let update: AppUpdate = { kind: 'full', snapshot };
      if (snapshot.selected && previous?.selected?.project.id === snapshot.selected.project.id) {
        const old = new Map((previous.selected.conversation ?? []).map(entry => [entry.id, JSON.stringify(entry)]));
        const { conversation, ...selected } = snapshot.selected;
        update = { kind: 'delta', generation: this.generation, revision: snapshot.revision!, baseRevision: previous.revision!, projectId: selected.project.id,
          projects: snapshot.projects, runtime: snapshot.runtime, account: snapshot.account, selected, entries: (conversation ?? []).filter(entry => old.get(entry.id) !== JSON.stringify(entry)) };
      }
      this.broadcast = snapshot;
      for (const listener of this.listeners) { try { listener(update); } catch {} }
    }, 60);
  }
  private snapshot(projectId = this.selectedId): AppSnapshot {
    const state = projectId ? this.states.get(projectId) : undefined;
    let selected: ProjectSnapshot | null = null;
    if (state) selected = {
      project: projectSummary(state.project),
      managementRevision: state.management?.revision ?? 0,
      nodes: state.nodes.map(n => { const { threads, ...definition } = n; return { ...definition, threadId: threads[state.project.mode] ?? null, status: n.status ?? 'idle', ...(this.runtimes.get(state.project.id)?.freshThreads?.has(threads[state.project.mode] ?? '') ? { historyPending: true } : {}) }; }),
      archivedNodes: (state.archivedNodes ?? []).map(({ id, name, threads }) => ({ id, name, threadId: threads[state.project.mode] ?? null })),
      tasks: state.tasks.map(stored => {
        const { nodeSnapshot, terminal, runId, nativeInput, mode, stopRequested, pauseRequested, previousTurnIds, resumeCount, ...task } = stored;
        const userMessage = (stored.status === 'queued' || stored.status === 'needs_reconciliation' && !!stored.steering) && this.isUserMessage(state, stored);
        return { ...task, ...(userMessage ? { userMessage: true as const } : {}), ...(userMessage && this.steeringTarget(state, stored) ? { canSteer: true as const } : {}) };
      }), handoffs: state.handoffs, activities: state.activities,
      resumeNodeIds: state.pauseSnapshot ?? [],
      reviewPolicy: state.reviewPolicy, humanReviews: state.humanReviews.map(review => humanReviewView(review, state.management)),
      messages: state.messages.map(messageSummary), templateSetup: normalizeTemplateSetupProgress(state.templateSetup),
      edges: state.edges, groups: state.groups ?? [], edgeLayouts: state.edgeLayouts ?? {}, conversation: state.conversation.map(entry => {
        const message = entry.direction === 'event' && (entry.content as any)?.type === 'messageSent' && state.messages.find(message => message.message_id === entry.messageId && message.fromNodeId === entry.nodeId);
        return message ? { ...entry, sentMessage: { content: message.request.content }, attachments: message.attachments } : entry;
      }).sort((a, b) => a.seq - b.seq), requests: [...this.requests.values()].filter(request => request.projectId === state.project.id),
    };
    return structuredClone({ generation: this.generation, revision: ++this.revision, projects: [...[...this.states.values()].map(s => projectSummary(s.project)), ...[...this.unavailable.values()].map(projectSummary)].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)), selected, account: this.account.status, runtime: projectId && this.storageErrors.has(projectId) ? { ...(this.runtimes.get(projectId)?.status ?? { connected: false, authenticated: false, accountLabel: null }), error: this.storageErrors.get(projectId)! } : projectId ? this.runtimes.get(projectId)?.status ?? null : null });
  }
  nodeIdentity(projectId: string, nodeId: string): McpIdentity {
    const node = this.state(projectId).nodes.find(n => n.id === nodeId); if (!node) throw new Error('目标节点不存在。');
    const existing = [...this.identities.values()].find(i => i.projectId === projectId && i.nodeId === nodeId);
    if (existing) return existing;
    const comfy = this.state(projectId).project.template === 'comfyui';
    const identity = { token: randomBytes(32).toString('base64url'), projectId, nodeId, tools: node.tools.filter(tool => comfy || !(COMFY_TOOLS as readonly string[]).includes(tool)), resultSchema: {}, comfy };
    this.bindEdges(this.state(projectId), identity);
    this.identities.set(identity.token, identity); return identity;
  }
  private bindEdges(state: ProjectState, identity: McpIdentity) {
    identity.edges = structuredClone(state.edges.filter(edge => edge.sourceNodeId === identity.nodeId));
  }
  private revoke(projectId: string, nodeId: string) { for (const [token, identity] of this.identities) if (identity.projectId === projectId && identity.nodeId === nodeId) this.identities.delete(token); }
  private addTask(state: ProjectState, node: StoredNode, instruction: string, input: unknown, status: StoredTask['status'] = 'queued', attempt = 1, runId = state.runId ?? randomUUID()): StoredTask {
    const { threads, ...nodeSnapshot } = node;
    const task: StoredTask = { id: randomUUID(), nodeId: node.id, instruction, status, turnId: null, threadId: null, attempt, input: structuredClone(input), result: null, error: null, createdAt: now(), finishedAt: null, runId, nodeSnapshot: structuredClone(nodeSnapshot), terminal: null, mode: state.project.mode };
    task.reviewDependencies = reviewDependencies(state, node.id);
    if (status === 'queued' && reviewGate(state, task.reviewDependencies).state !== 'ready') task.status = 'waiting_review';
    state.tasks.push(task); return task;
  }
  private taskReviewGate(state: ProjectState, task: StoredTask) {
    // Reuse first-submission binding without changing paused/source/native execution facts.
    const candidate = { ...task, status: 'queued' as const, turnId: null, previousTurnIds: [], reviewDependencies: structuredClone(task.reviewDependencies ?? []) };
    reconcileReviewTasks({ ...state, tasks: [candidate] });
    task.reviewDependencies = candidate.reviewDependencies;
    return reviewGate(state, task.reviewDependencies ?? []);
  }
  private applyNodeChange(state: ProjectState, value: NodeDefinition, actor: McpIdentity | null, relatedTo?: string, condition = ''): StoredNode {
    const node = validateNode(value), existing = state.nodes.find(n => n.id === node.id);
    if (state.project.template !== 'comfyui' && node.tools.some(tool => (COMFY_TOOLS as readonly string[]).includes(tool))) throw new WorkflowError('PERMISSION_DENIED', 'Comfy 工具仅适用于 Comfy 项目。');
    if (state.archivedNodes?.some(item => item.id === node.id)) throw new WorkflowError('TARGET_UNAVAILABLE', '该节点标识已删除并保留在历史中，请使用新的节点标识。');
    if (relatedTo !== undefined && (!state.nodes.some(item => item.id === relatedTo) || relatedTo === node.id || existing)) throw new WorkflowError('TARGET_UNAVAILABLE', '请选择已有节点来创建新的关联节点。');
    if (typeof condition !== 'string' || condition.includes('\0')) throw new Error('关联条件必须是文本。');
    if (state.tasks.some(t => t.nodeId === node.id && ['running', 'paused', 'queued', 'waiting_source', 'waiting_review', 'needs_reconciliation'].includes(t.status))) throw new WorkflowError('TARGET_UNAVAILABLE', '节点仍有活动或待处理任务，请处理完后修改配置。');
    if (existing && node.revision !== existing.revision) throw new WorkflowError('REVISION_CONFLICT', '节点已被更新，请重新读取后再保存。');
    if (actor) {
      if (!existing && node.revision !== 0) throw new WorkflowError('REVISION_CONFLICT', '新节点必须使用 revision 0。');
      const added = node.tools.filter(tool => !existing?.tools.includes(tool));
      if (added.includes('update_workflow')) throw new WorkflowError('PERMISSION_DENIED', 'Agent 不能给其他节点授予流程修改权限。');
      if (added.some(tool => ['send_message', 'get_delivery', 'read_history', 'request_review', 'get_review', ...MANAGEMENT_TOOLS, ...COMFY_TOOLS].includes(tool) && !actor.tools.includes(tool))) throw new WorkflowError('PERMISSION_DENIED', 'Agent 只能委派自己已获准使用的新协作工具。');
    }
    const next: StoredNode = { ...node, position: existing?.position ?? node.position, revision: (existing?.revision ?? 0) + 1, threads: existing?.threads ?? {}, status: existing?.status ?? 'idle' };
    state.nodes = existing ? state.nodes.map(item => item.id === node.id ? next : item) : [...state.nodes, next];
    if (relatedTo) this.applyEdgeChange(state, { id: randomUUID(), sourceNodeId: relatedTo, targetNodeId: node.id, condition, revision: 0 });
    this.activity(state, node.id, null, 'definition', `${existing ? '更新' : '创建'}节点「${node.name}」`);
    return next;
  }
  private applyEdgeChange(state: ProjectState, edge: WorkflowEdge): WorkflowEdge {
    if (!edge || typeof edge.id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(edge.id) || !state.nodes.some(node => node.id === edge.sourceNodeId) || !state.nodes.some(node => node.id === edge.targetNodeId) || edge.sourceNodeId === edge.targetNodeId || typeof edge.condition !== 'string' || edge.condition.includes('\0')) throw new Error('关联边配置不正确。');
    const existing = state.edges.find(item => item.id === edge.id);
    if ((existing && edge.revision !== existing.revision) || (!existing && edge.revision !== 0)) throw new WorkflowError('REVISION_CONFLICT', '关联条件已更新，请重新读取后保存；新边必须使用 revision 0。');
    const next: WorkflowEdge = { id: edge.id, sourceNodeId: edge.sourceNodeId, targetNodeId: edge.targetNodeId, condition: edge.condition, revision: (existing?.revision ?? 0) + 1 };
    if (existing && (existing.sourceNodeId !== next.sourceNodeId || existing.targetNodeId !== next.targetNodeId)) delete state.edgeLayouts?.[edge.id];
    if (existing) state.edges[state.edges.indexOf(existing)] = next; else state.edges.push(next);
    return next;
  }
  private applyGroupChange(state: ProjectState, group: WorkflowGroup): WorkflowGroup {
    if (!group || typeof group.id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(group.id)
      || !Array.isArray(group.nodeIds) || !group.nodeIds.length || new Set(group.nodeIds).size !== group.nodeIds.length
      || group.nodeIds.some(id => typeof id !== 'string' || !state.nodes.some(node => node.id === id))
      || !group.nodeIds.includes(group.coordinatorNodeId)) throw new Error('分组必须包含本项目的有效节点，成员不能重复，协调节点必须属于分组。');
    const groups = state.groups ?? [], existing = groups.find(item => item.id === group.id);
    if (!Number.isSafeInteger(group.revision) || group.revision < 0 || (existing ? group.revision !== existing.revision : group.revision !== 0)) throw new WorkflowError('REVISION_CONFLICT', '分组已更新，请重新读取后保存；新分组必须使用 revision 0。');
    if (groups.some(item => item.id !== group.id && item.nodeIds.some(id => group.nodeIds.includes(id)))) throw new Error('节点只能属于一个分组，请先从原分组移除。');
    const next: WorkflowGroup = { id: group.id, name: text(group.name, '分组名称', 80), nodeIds: [...group.nodeIds], coordinatorNodeId: group.coordinatorNodeId, revision: (existing?.revision ?? 0) + 1 };
    state.groups = existing ? groups.map(item => item.id === group.id ? next : item) : [...groups, next];
    this.activity(state, null, null, 'definition', `${existing ? '更新' : '创建'}分组「${next.name}」`);
    return next;
  }
  private deleteGroup(state: ProjectState, groupId: string, revision: number) {
    const group = state.groups?.find(item => item.id === groupId);
    if (!group) throw new WorkflowError('TARGET_UNAVAILABLE', '分组不存在或已经删除。');
    if (revision !== group.revision) throw new WorkflowError('REVISION_CONFLICT', '分组已更新，请重新读取后删除。');
    state.groups = state.groups!.filter(item => item.id !== groupId);
    this.activity(state, null, null, 'definition', `解除分组「${group.name}」`);
  }
  private saveNode(state: ProjectState, value: any, fromAgent = false, relatedTo?: string, condition = '') {
    if (fromAgent && value?.tools?.some((tool: unknown) => ['update_workflow', 'send_message', 'get_delivery', 'read_history', 'request_review', 'get_review', ...MANAGEMENT_TOOLS, ...COMFY_TOOLS].includes(tool as string))) throw new Error('Agent 不能通过旧参数授予流程修改权限或新的协作工具。');
    let node!: StoredNode;
    this.commit(state, draft => { node = this.applyNodeChange(draft, value, null, relatedTo, condition); });
    this.revoke(state.project.id, node.id);
    return { nodeId: node.id, revision: node.revision };
  }
  command(command: AppCommand, actionId?: string): Promise<AppReply> {
    if (command && (command.type === 'send_message' || command.type === 'start' || command.type === 'retry_task')) {
      const epoch = this.stopEpochs.get(command.projectId) ?? 0;
      const nodeId = 'nodeId' in command ? command.nodeId : command.type === 'retry_task' ? this.states.get(command.projectId)?.tasks.find(task => task.id === command.taskId)?.nodeId : undefined;
      const key = `${command.projectId}:${nodeId}`;
      const previous = this.admissions.get(key) ?? Promise.resolve();
      const admission = previous.catch(() => {}).then(() => { this.checkAdmission(command.projectId, epoch); return this.executeCommand(command, epoch, actionId); });
      this.admissions.set(key, admission);
      return admission.finally(() => { if (this.admissions.get(key) === admission) this.admissions.delete(key); });
    }
    return this.executeCommand(command, 0, actionId).catch(error => {
      if ((command.type === 'stop' || command.type === 'pause' || command.type === 'pause_node') && this.storageErrors.has(command.projectId)) {
        const state = this.state(command.projectId);
        if (command.type === 'stop') this.stopEpochs.set(command.projectId, (this.stopEpochs.get(command.projectId) ?? 0) + 1);
        for (const task of state.tasks.filter(task => ['running', 'needs_reconciliation'].includes(task.status) && (command.type !== 'pause_node' || task.nodeId === command.nodeId))) this.interruptUncertain(state, task);
        const message = `${this.storageErrors.get(command.projectId)} 已尽力请求中断现有原生执行，结果未知，未确认保存或暂停。`;
        this.storageErrors.set(command.projectId, message); this.emit();
        throw Object.assign(new Error(message), { outcome: 'unknown' });
      }
      throw error;
    });
  }
  private checkAdmission(projectId: string, epoch: number) {
    if (this.closed || (this.stopEpochs.get(projectId) ?? 0) !== epoch) throw Object.assign(new Error('启动操作已被停止或关闭取消，请核对后重新操作。'), { code: 'COMMAND_CANCELLED' });
  }
  private writeCatalog(states: ProjectState[], excludedRoot?: string) {
    insideProject(this.options.workbenchRoot, this.catalogPath);
    const temporary = insideProject(this.options.workbenchRoot, `${this.catalogPath}.tmp`);
    const roots = [...states.map(state => state.project.root), ...[...this.unavailable.values()].filter(project =>
      project.root.toLowerCase() !== excludedRoot?.toLowerCase() && !this.pendingProjectDeletions.has(project.id)).map(project => project.root)];
    writeFileSync(temporary, JSON.stringify([...new Set(roots)], null, 2), { flush: true });
    renameSync(temporary, this.catalogPath);
  }
  private deletionUnavailable(project: ProjectDeletion['project'], error: unknown) {
    this.unavailable.set(project.id, { ...project, status: 'blocked', mode: 'codex', updatedAt: now(), unavailable: `项目删除未完成：${error instanceof Error ? error.message : String(error)}` });
  }
  private finishProjectDeletion(record: ProjectDeletion, startupRoots?: string[]) {
    try {
      if (record.waitForUnlock) {
        const registered = startupRoots ?? [...this.states.values()].map(state => state.project.root).concat([...this.unavailable.values()].filter(project => project.id !== record.project.id).map(project => project.root), [...this.projectCreations.keys()]);
        if (registered.some(root => projectDeletionContains(record, root))) throw new Error('待删除目录内还有其他登记的项目，请先处理这些项目。');
        this.feed.assertProjectDirectoryUnused(record.project.root);
      }
      completeProjectDeletion(this.options.workbenchRoot, record);
    }
    catch (error) {
      this.pendingProjectDeletions.set(record.project.id, record);
      this.deletionUnavailable(record.project, error);
      throw error;
    }
    this.pendingProjectDeletions.delete(record.project.id);
    this.unavailable.delete(record.project.id);
  }
  private forgetProject(projectId: string) {
    this.stores.delete(projectId);
    this.states.delete(projectId);
    this.storageErrors.delete(projectId);
    if (this.selectedId === projectId) this.selectedId = undefined;
  }
  private requireDirectoryNotDeleting(root: string) {
    if ([...this.pendingProjectDeletions.values()].some(record => projectDeletionContains(record, root))) throw new Error('该目录的项目删除尚未完成，请先重试删除。');
  }
  private async createProject(command: Extract<AppCommand, { type: 'create_project' }>): Promise<AppReply> {
    if (command.template !== undefined && !isProjectTemplate(command.template)) throw new Error('项目模板不正确。');
    const root = ensureProjectDirectory(command.root);
    const name = text(command.name, '项目名称', 100);
    const key = root.toLowerCase();
    this.requireDirectoryNotDeleting(root);
    const creation = (this.projectCreations.get(key) ?? Promise.resolve()).catch(() => {}).then(async () => {
      if (this.closed) throw new Error('应用后台不可用。');
      const known = [...this.states.values()].find(state => state.project.root.toLowerCase() === key);
      if (known) {
        if (this.deletingProjects.has(known.project.id) || this.resettingProjects.has(known.project.id)) throw new Error('项目正在删除或重置，请稍后重新打开。');
        this.selectedId = known.project.id;
        this.alignLegacyDocumentNames(known);
        return { snapshot: this.snapshot(), projectCreated: false };
      }
      const store = new ProjectStore(root); let state: ProjectState | null, projectCreated = false;
      try {
        store.claim();
        state = store.read();
        if (!state && [...this.unavailable.values()].some(project => project.root.toLowerCase() === key)) throw new Error('项目状态缺失，无法恢复。请核对数据目录，或从列表移除后明确创建新项目。');
        if (state) this.recoverState(state);
        else {
          const template = command.template === 'web-product' ? createWebProductTemplate() : command.template && command.template !== 'comfyui' ? createWorkflowTemplate(command.template) : null;
          const layout = template && await arrangeWorkflow(template.nodes.map(({ id }) => ({ id, measured: templateCardSize })), template.edges, {}, undefined, template.groups);
          if (this.closed) throw new Error('应用后台不可用。');
          projectCreated = true;
          state = { project: { id: randomUUID(), name, root, status: 'idle', mode: 'codex', updatedAt: now(), ...(command.template ? { template: command.template } : {}) }, nodes: command.template === 'comfyui' ? createComfyTemplate() : template ? template.nodes.map(node => ({ ...node, threads: {}, status: 'idle' })) : defaultNodes(), tasks: [], handoffs: [], activities: [], edges: template?.edges ?? [], groups: template?.groups ?? [], conversation: [], messages: [], workflowReceipts: [], reviewPolicy: template ? createWebProductReviewPolicy() : { revision: 0, checkpoints: [] }, humanReviews: [], runId: null, maxSteps: 12 };
          if (template) state.templateSetup = { status: 'pending', items: [] };
          if (layout) {
            const positions = new Map(layout.positions.map(item => [item.nodeId, validatePosition(item.position)]));
            for (const node of state.nodes) node.position = positions.get(node.id)!;
            state.edgeLayouts = Object.fromEntries(layout.edgeLayouts.map(item => [item.edgeId, validateEdgeLayout(item.layout)]));
          }
          if (command.template === 'web-product') initializeWebProductFiles(root, name);
        }
        store.save(state);
        this.writeCatalog([...this.states.values(), state], root);
      } catch (error) { store.close(); throw error; }
      for (const [id, project] of this.unavailable) if (project.root.toLowerCase() === key) this.unavailable.delete(id);
      this.stores.set(state.project.id, store); this.states.set(state.project.id, state); this.selectedId = state.project.id;
      if (!projectCreated) this.alignLegacyDocumentNames(state);
      this.emit(); return { snapshot: this.snapshot(), projectCreated };
    });
    this.projectCreations.set(key, creation);
    try { return await creation; }
    finally { if (this.projectCreations.get(key) === creation) this.projectCreations.delete(key); }
  }
  private async executeCommand(command: AppCommand, admissionEpoch = 0, actionId?: string): Promise<AppReply> {
    if (!command || typeof command !== 'object' || this.closed) throw new Error('应用后台不可用。');
    if (command.type === 'get_feed_execution_comparison') return { snapshot: this.snapshot(), feedExecutionComparison: this.feed.readExecutionComparison(command) };
    if (isFeedCommand(command)) return { snapshot: this.snapshot(), feed: await this.feed.command(command) };
    if (command.type === 'get_notes' || command.type === 'update_note') {
      const store = this.notes ??= new NotesStore(this.options.workbenchRoot);
      return command.type === 'get_notes' ? { snapshot: this.snapshot(), notes: store.read() } : { snapshot: this.snapshot(), ...store.mutate(command.input) };
    }
    if (command.type === 'snapshot') {
      if (command.projectId) {
        const state = this.state(command.projectId);
        if (!command.background) {
          this.selectedId = command.projectId;
          this.alignLegacyDocumentNames(state);
        }
      }
      return { snapshot: this.snapshot(command.projectId) };
    }
    if (command.type === 'connect_account') { await this.account.connect(); this.feed.wake(); for (const id of this.states.keys()) void this.pump(id); return { snapshot: this.snapshot() }; }
    if (command.type === 'login') {
      if (this.feed.hasActiveRuns() || [...this.states.values()].some(state => state.tasks.some(task => task.status === 'running' && task.mode !== 'demo'))) throw new Error('请先暂停或等待正在执行的 Codex 任务结束，再登录账号。');
      const authUrl = await this.account.login(actionId); return { snapshot: this.snapshot(), authUrl };
    }
    if (command.type === 'cancel_account_login') {
      await this.account.cancelLogin(command.requestId);
      return { snapshot: this.snapshot() };
    }
    if (command.type === 'create_demo') {
      const root = projectDirectory(this.options.workbenchRoot, '.runtime', 'demo-project');
      const reply = await this.command({ type: 'create_project', name: '发布清单 · 演练项目', root });
      const state = this.state(reply.snapshot.selected!.project.id);
      if (state.project.status === 'idle') this.commit(state, draft => {
        if (!draft.tasks.length && !draft.edges.length) {
          for (const [from, to, condition] of [['plan', 'implement', '规划已准备好，需要编写清单'], ['implement', 'review', '清单已完成，需要独立审查'], ['review', 'implement', '发现缺少回滚步骤，需要修改']]) this.applyEdgeChange(draft, { id: `demo-${from}-${to}`, sourceNodeId: from, targetNodeId: to, condition, revision: 0 });
        }
        draft.project.mode = 'demo';
      });
      return { snapshot: this.snapshot() };
    }
    if (command.type === 'create_project') return this.createProject(command);
    if (command.type === 'delete_project') {
      const project = this.states.get(command.projectId)?.project ?? this.unavailable.get(command.projectId);
      if (!project || command.confirmedRoot !== project.root) throw new Error('请重新确认要永久删除的项目目录。');
      const pending = this.pendingProjectDeletions.get(command.projectId);
      if (pending) {
        try { this.finishProjectDeletion(pending); }
        finally { this.emit(); }
        return { snapshot: this.snapshot() };
      }
      if (this.unavailable.has(command.projectId)) {
        if (lstatSync(project.root, { throwIfNoEntry: false })) throw new Error('项目状态不可用，请先恢复访问并核对未完成的任务。');
        this.writeCatalog([...this.states.values()], project.root);
        this.unavailable.delete(command.projectId); this.emit(); return { snapshot: this.snapshot() };
      }
    }
    const state = this.state(command.projectId); this.requireStorage(command.projectId);
    if (this.templateSetups.has(state.project.id) && !['template_setup', 'catalog', 'read_history', 'search_project_items', 'get_project_item', 'stop', 'pause', 'pause_node'].includes(command.type)) throw new Error('模板能力正在准备，请等待完成后修改或启动项目。');
    if (this.deletingProjects.has(state.project.id) || this.resettingProjects.has(state.project.id)) throw new Error('项目正在删除或重置，请稍后操作。');
    if (state.project.status === 'completed' && (command.type === 'pause' || command.type === 'pause_node')) return { snapshot: this.snapshot() };
    if ((command.type === 'resume' || command.type === 'resume_node') && state.stopRequested
      && state.tasks.some(task => !['completed', 'failed', 'cancelled'].includes(task.status))) throw new Error('本轮已请求停止，请等待停止完成后开始新任务，或核对后明确重试。');
    switch (command.type) {
      case 'reset_workflow': {
        if (state.project.template === 'comfyui') throw new Error('ComfyUI 项目不能重置协作图；请在原生画布中管理工作流和版本。');
        if (command.confirmed !== true) throw new Error('重置前请明确确认清空全部节点会话，此操作不可撤销。');
        const id = state.project.id;
        const assertIdle = () => {
          if (state.tasks.some(task => !['completed', 'failed', 'cancelled'].includes(task.status))
            || [...this.requests.values()].some(request => request.projectId === id)
            || [...this.admissions.keys(), ...this.pumping].some(key => key.startsWith(`${id}:`))
            || this.connectingRuntimes.has(id)) throw new Error('工作流仍有未完成任务、启动操作或待回应请求，请先停止本轮并处理待核对状态后再重置。');
        };
        assertIdle();
        this.resettingProjects.add(id);
        const runtime = this.runtimes.get(id);
        this.runtimes.delete(id);
        try {
          // Fence old history reads and native callbacks before replacing their session state.
          if (runtime) await this.closeRuntime(runtime);
          if (this.closed) throw new Error('应用正在退出，会话尚未重置。');
          assertIdle();
          this.resettingProjects.delete(id);
          this.commit(state, draft => {
            for (const node of draft.nodes) { node.threads = {}; node.status = 'idle'; }
            for (const node of draft.archivedNodes ?? []) node.threads = {};
            draft.tasks = []; draft.handoffs = []; draft.conversation = []; draft.messages = [];
            draft.activities = []; draft.workflowReceipts = []; draft.humanReviews = [];
            draft.runId = null; draft.pauseSnapshot = []; draft.stopRequested = false;
          });
          for (const node of [...state.nodes, ...(state.archivedNodes ?? [])]) this.revoke(id, node.id);
          this.stopEpochs.set(id, (this.stopEpochs.get(id) ?? 0) + 1);
          this.broadcast = null;
        } finally { this.resettingProjects.delete(id); }
        break;
      }
      case 'search_project_items': { this.observeProjectDocuments(state); return { snapshot: this.snapshot(), projectItems: queryProjectItems(state, command.query) }; }
      case 'get_project_item': { this.observeProjectDocuments(state); return { snapshot: this.snapshot(), projectItem: readProjectItem(state, command.itemId, { cursor: command.cursor, limit: command.limit, commentId: command.commentId }) }; }
      case 'update_project_item': { const result = this.updateProjectItem(state, command.input, { kind: 'user' }); return { snapshot: this.snapshot(), projectItem: result.detail, itemReceipt: result.receipt }; }
      case 'rename_project': {
        const name = text(command.name, '项目名称', 100);
        this.commit(state, draft => { draft.project.name = name; }); break;
      }
      case 'delete_project': {
        const { id, root, name } = state.project;
        if (state.tasks.some(task => !['completed', 'failed', 'cancelled'].includes(task.status))
          || [...this.requests.values()].some(request => request.projectId === id)
          || [...this.admissions.keys()].some(key => key.startsWith(`${id}:`))) throw new Error('项目仍有未完成任务、启动操作或待回应请求，请先处理后再删除。');
        this.deletingProjects.add(id);
        try {
          if (state.project.template === 'comfyui') {
            if (!this.options.comfyHost) throw new Error('Comfy 宿主不可用，无法核对项目未决操作。');
            await this.options.comfyHost.closeProject(id, true);
          }
          this.persist(state);
          this.stopEpochs.set(id, (this.stopEpochs.get(id) ?? 0) + 1);
          this.runtimes.delete(id); this.connectingRuntimes.delete(id);
          for (const node of state.nodes) this.revoke(id, node.id);
          const runtimes = [...this.ownedRuntimes].filter(runtime => runtime.projectId === id);
          await Promise.all(runtimes.map(runtime => this.closeRuntime(runtime, true)));
          if (this.closed) throw new Error('应用正在退出，项目仍保留在列表中。');
          this.feed.assertProjectDirectoryUnused(root);
          const otherRoots = [...this.states.values()].filter(item => item !== state).map(item => item.project.root);
          otherRoots.push(...[...this.unavailable.values()].map(project => project.root), ...this.projectCreations.keys());
          const store = this.stores.get(id)!;
          let record = prepareProjectDeletion(this.options.workbenchRoot, { id, root, name }, otherRoots, this.options.accountRoot, store.rootIdentity);
          this.clearStream(id);
          try {
            store.close();
            this.stores.delete(id);
            record = stageOrDeferProjectDeletion(this.options.workbenchRoot, record);
            this.writeCatalog([...this.states.values()].filter(item => item !== state));
          } catch (error) {
            try {
              rollBackProjectDeletion(this.options.workbenchRoot, record);
              const store = new ProjectStore(root);
              try { store.claim(); store.read({ recover: false }); this.stores.set(id, store); }
              catch (reopenError) { store.close(); throw reopenError; }
            } catch (recoveryError) {
              this.forgetProject(id);
              this.deletionUnavailable(record.project, recoveryError);
              this.emit();
              throw new AggregateError([error, recoveryError], '项目删除未完成，原始文件需要核对。');
            }
            throw error;
          }
          this.forgetProject(id);
          try { this.finishProjectDeletion(record); }
          finally { this.emit(); }
        } finally { this.deletingProjects.delete(id); }
        break;
      }
      case 'trust_hooks': {
        if (!Array.isArray(command.hooks) || !command.hooks.length || command.hooks.length > 100 || command.hooks.some(hook => !hook || typeof hook.key !== 'string' || !hook.key || typeof hook.currentHash !== 'string' || !hook.currentHash)) throw new Error('请先审核并选择要信任的 hooks。');
        const runtime = await this.runtime(state, 'codex');
        const list = await runtime.client.rpc('hooks/list', { cwds: [state.project.root] });
        if (!this.currentRuntime(state.project.id, runtime)) throw new Error('原生连接已结束，请重新查看 Hook 后操作。');
        const available = Array.isArray(list?.data) ? list.data.flatMap((group: any) => Array.isArray(group.hooks) ? group.hooks : []) : [];
        const value: Record<string, { trusted_hash: string }> = Object.create(null);
        for (const reviewed of command.hooks) {
          const hook = available.find((item: any) => item.key === reviewed.key);
          if (!hook || hook.currentHash !== reviewed.currentHash) throw new Error('Hook 内容已变化，请重新查看来源和命令后确认。');
          if (typeof hook.command !== 'string' || !hook.command.trim()) throw new Error('原生宿主尚未提供可审核的 Hook 命令。');
          insideProject(state.project.root, hook.sourcePath);
          value[reviewed.key] = { trusted_hash: reviewed.currentHash };
        }
        const result = await runtime.client.rpc('config/batchWrite', { edits: [{ keyPath: 'hooks.state', value, mergeStrategy: 'upsert' }], filePath: null, expectedVersion: null, reloadUserConfig: true });
        const expected = join(state.project.root, '.mixcat', 'codex', 'config.toml');
        if (typeof result.filePath !== 'string' || resolve(result.filePath).toLowerCase() !== resolve(expected).toLowerCase()) throw new Error('原生 hooks 配置写入位置不符，请核对原生宿主状态。');
        const catalog = await loadCapabilityCatalog(runtime.client, state.project.root);
        const observed = await loadRuntimeCapabilities(runtime.client, state.project.root);
        if (!this.currentRuntime(state.project.id, runtime)) throw new Error('原生连接已结束，请重新查看 Hook 状态。');
        catalog.hooks = observed.hooks; catalog.mcpServers = observed.mcpServers; catalog.errors.push(...observed.errors);
        if (command.hooks.some(reviewed => !observed.hooks.some(hook => hook.key === reviewed.key && hook.currentHash === reviewed.currentHash && ['trusted', 'managed'].includes(hook.trustStatus)))) throw new Error('原生信任尚未生效或 Hook 内容再次变化，请重新审核。');
        this.activity(state, null, null, 'capability', `用户已通过原生配置接口信任 ${command.hooks.length} 个项目 hooks。`); this.persist(state);
        return { snapshot: this.snapshot(), catalog };
      }
      case 'template_setup': {
        const template = BUILTIN_TEMPLATES.find(item => item.id === state.project.template);
        if (!template || !state.templateSetup) throw new Error('只有新建模板项目可以准备模板能力。');
        if (!['inspect', 'install'].includes(command.phase)) throw new Error('模板能力操作不正确。');
        if (this.templateSetups.has(state.project.id)) throw new Error('模板能力正在准备，请等待当前操作完成。');
        const preparation = this.prepareTemplateCapabilities(state, template.id, command);
        this.templateSetups.set(state.project.id, preparation);
        try { return await preparation; }
        finally { if (this.templateSetups.get(state.project.id) === preparation) this.templateSetups.delete(state.project.id); }
      }
      case 'configure_template': return this.configureTemplate(state);
      case 'save_review_policy': {
        this.commit(state, draft => { draft.reviewPolicy = validateReviewPolicy(command.policy, draft); reconcileReviewTasks(draft); }); break;
      }
      case 'decide_review': await this.decideReview(state, command, actionId); break;
      case 'withdraw_review': {
        this.commit(state, draft => {
          const review = this.currentReview(draft, command);
          review.status = 'withdrawn'; reconcileReviewTasks(draft);
          this.activity(draft, review.nodeId, review.taskId, 'review', `撤回核对「${review.title}」版本 ${review.version}`);
        }); break;
      }
      case 'cancel_review_task': {
        this.commit(state, draft => {
          const task = draft.tasks.find(item => item.id === command.taskId);
          if (!task || task.status !== 'waiting_review') throw new Error('只能单独取消等待人工核对的任务。');
          task.status = 'cancelled'; task.finishedAt = now();
          this.activity(draft, task.nodeId, task.id, 'review', '用户取消等待人工核对的任务。');
        }); break;
      }
      case 'save_node': this.saveNode(state, command.node, false, command.relatedTo, command.condition); break;
      case 'save_group': this.commit(state, draft => { this.applyGroupChange(draft, command.group); }); break;
      case 'delete_group': this.commit(state, draft => { this.deleteGroup(draft, command.groupId, command.revision); }); break;
      case 'delete_node': {
        const node = state.nodes.find(item => item.id === command.nodeId); if (!node) throw new Error('节点不存在或已经删除。');
        if (state.groups?.some(group => group.coordinatorNodeId === node.id)) throw new Error('节点仍是分组协调节点，请先更换协调节点或解除分组。');
        if (state.reviewPolicy.checkpoints.some(point => point.ownerNodeId === node.id || point.requiredForNodeIds.includes(node.id)) || state.humanReviews.some(review => review.nodeId === node.id && review.status === 'pending')) throw new Error('节点仍有关联的核对约束或待回答事项，请先处理后再删除。');
        if (state.tasks.some(task => task.nodeId === node.id && ['running', 'paused', 'queued', 'waiting_source', 'waiting_review', 'needs_reconciliation'].includes(task.status)) || [...this.requests.values()].some(request => request.projectId === state.project.id && request.nodeId === node.id)) throw new Error('节点仍有未完成任务或待回应请求，请先停止任务或核对执行结果后再删除。');
        this.commit(state, draft => {
          draft.archivedNodes = [...(draft.archivedNodes ?? []), { id: node.id, name: node.name, threads: { ...node.threads } }];
          draft.nodes = draft.nodes.filter(item => item.id !== node.id);
          draft.groups = draft.groups?.map(group => group.nodeIds.includes(node.id) ? { ...group, nodeIds: group.nodeIds.filter(id => id !== node.id), revision: group.revision + 1 } : group);
          draft.edges = draft.edges.filter(edge => edge.sourceNodeId !== node.id && edge.targetNodeId !== node.id);
          for (const id of Object.keys(draft.edgeLayouts ?? {})) if (!draft.edges.some(edge => edge.id === id)) delete draft.edgeLayouts![id];
          draft.pauseSnapshot = draft.pauseSnapshot?.filter(id => id !== node.id);
          this.activity(draft, node.id, null, 'definition', `删除节点「${node.name}」，会话和任务历史已保留。`);
        });
        this.revoke(state.project.id, node.id); break;
      }
      case 'save_edge': {
        this.commit(state, draft => { this.applyEdgeChange(draft, command.edge); }); break;
      }
      case 'save_edge_layout': {
        const layout = validateEdgeLayout(command.layout);
        this.commit(state, draft => {
          if (!draft.edges.some(edge => edge.id === command.edgeId)) throw new Error('关联边不存在或已经删除。');
          if ((draft.edgeLayouts?.[command.edgeId]?.revision ?? 0) !== layout.revision) throw new WorkflowError('REVISION_CONFLICT', '连线布局已更新，请重新读取后调整。');
          draft.edgeLayouts = { ...draft.edgeLayouts, [command.edgeId]: { ...layout, revision: layout.revision + 1 } };
        }); break;
      }
      case 'delete_edge': this.commit(state, draft => { draft.edges = draft.edges.filter(edge => edge.id !== command.edgeId); delete draft.edgeLayouts?.[command.edgeId]; }); break;
      case 'catalog': {
        if (command.nodeId && !state.nodes.some(node => node.id === command.nodeId)) throw new Error('节点不存在。');
        const runtime = await this.runtime(state, 'codex');
        if (!this.currentRuntime(state.project.id, runtime)) throw new Error('能力目录所属连接已经结束。');
        const catalog = await loadCapabilityCatalog(runtime.client, state.project.root);
        if (!this.currentRuntime(state.project.id, runtime)) throw new Error('能力目录所属连接已经结束，请重试。');
        return { snapshot: this.snapshot(), catalog };
      }
      case 'respond_native': {
        const request = this.requests.get(command.requestKey), runtime = this.runtimes.get(state.project.id);
        if (!request || request.projectId !== state.project.id || !runtime?.status.connected || !runtime.client.respond) throw new Error(NATIVE_REQUEST_UNAVAILABLE);
        validateNativeResponse(request, command.result);
        runtime.client.respond(request.id, command.result); this.requests.delete(request.key); this.emit(); break;
      }
      case 'read_history': { const historyPending = await this.readHistory(state, command.nodeId); return { snapshot: this.snapshot(), historyPending: !!historyPending }; }
      case 'move_node': {
        const node = state.nodes.find(n => n.id === command.nodeId); if (!node) throw new Error('目标节点不存在。');
        const position = validatePosition(command.position);
        this.commit(state, draft => { draft.nodes.find(item => item.id === node.id)!.position = position; }); break;
      }
      case 'move_nodes': {
        if (!Array.isArray(command.positions) || !command.positions.length) throw new Error('请提供要整理的节点位置。');
        const positions = new Map<string, NodeDefinition['position']>();
        for (const item of command.positions) {
          if (!item || typeof item.nodeId !== 'string' || positions.has(item.nodeId) || !state.nodes.some(node => node.id === item.nodeId)) throw new Error('整理包含不存在或重复的节点。');
          positions.set(item.nodeId, validatePosition(item.position));
        }
        const layouts = new Map<string, EdgeLayout>();
        if (command.edgeLayouts !== undefined) {
          if (!Array.isArray(command.edgeLayouts) || command.edgeLayouts.length !== state.edges.length || positions.size !== state.nodes.length) throw new WorkflowError('REVISION_CONFLICT', '工作流已变化，请重新整理。');
          for (const item of command.edgeLayouts) {
            const edge = item && state.edges.find(edge => edge.id === item.edgeId);
            if (!edge || edge.revision !== item.edgeRevision || layouts.has(item.edgeId)) throw new WorkflowError('REVISION_CONFLICT', '关联边已变化，请重新整理。');
            const layout = validateEdgeLayout(item.layout), revision = Object.hasOwn(state.edgeLayouts ?? {}, item.edgeId) ? state.edgeLayouts![item.edgeId].revision : 0;
            if (revision !== layout.revision) throw new WorkflowError('REVISION_CONFLICT', '连线布局已更新，请重新整理。');
            layouts.set(item.edgeId, { ...layout, revision: revision + 1 });
          }
        }
        this.commit(state, draft => {
          for (const node of draft.nodes) { const position = positions.get(node.id); if (position) node.position = position; }
          if (command.edgeLayouts !== undefined) draft.edgeLayouts = { ...draft.edgeLayouts, ...Object.fromEntries(layouts) };
        });
        break;
      }
      case 'connect': if (state.tasks.some(t => t.status === 'running')) throw new Error('请先停止或等待当前任务结束，再连接原生环境。'); await this.runtime(state, 'codex'); await this.refreshAccount(state); break;
      case 'steer_node_message': await this.steerNodeMessage(state, command); break;
      case 'send_message':
      case 'start': {
        if (!['codex', 'demo'].includes(command.mode)) throw new Error('执行模式不正确。');
        if (state.project.mode !== command.mode && (state.humanReviews.some(review => review.status === 'pending') || state.tasks.some(t => ['running', 'paused', 'queued', 'waiting_source', 'waiting_review', 'needs_reconciliation'].includes(t.status)))) throw new Error('请先完成当前任务，再切换执行模式。');
        if (!state.nodes.some(n => n.id === command.nodeId)) throw new Error('请选择起始节点。');
        let input: NativeInput[] | undefined;
        if (command.type === 'send_message') {
          if (!Array.isArray(command.input) || !command.input.length || command.input.some(item => !item || typeof item !== 'object' || typeof item.type !== 'string' || !item.type.trim())) throw new Error('消息必须包含原生支持的内容块。');
          input = structuredClone(command.input);
        }
        const instruction = input ? contentText(input) : text((command as Extract<AppCommand, { type: 'start' }>).instruction, '任务');
        if (reviewGate(state, reviewDependencies(state, command.nodeId)).state === 'ready') {
          const runtime = await this.runtime(state, command.mode);
          this.checkAdmission(state.project.id, admissionEpoch);
          if (command.mode === 'codex') { await this.refreshAccount(state); this.checkAdmission(state.project.id, admissionEpoch); if (!this.currentRuntime(state.project.id, runtime) || !runtime.status.authenticated) throw new Error('请先在设置中连接并登录客户端 Codex 账号。演练模式无需登录。'); }
        }
        if (state.project.mode !== command.mode && (state.humanReviews.some(review => review.status === 'pending') || state.tasks.some(t => ['running', 'paused', 'queued', 'waiting_source', 'waiting_review', 'needs_reconciliation'].includes(t.status)))) throw new Error('请先完成当前任务，再切换执行模式。');
        const node = state.nodes.find(n => n.id === command.nodeId); if (!node) throw new Error('目标节点已不存在，请重新选择。');
        const runId = randomUUID();
        this.commit(state, draft => {
        draft.project.mode = command.mode; if (command.type === 'start') draft.runId = runId; draft.stopRequested = false;
        const task = this.addTask(draft, node, instruction, input ?? null, 'queued', 1, runId);
        if (command.work_context !== undefined) task.workContext = captureWorkContext(draft, command.work_context);
        task.nativeInput = input;
        recordInput(draft, task);
        this.activity(draft, node.id, null, 'run', command.mode === 'demo' ? '开始本地演练：固定步骤验证传输与调度，不调用模型。' : '开始 Codex 原生执行。');
        }); void this.pump(state.project.id); break;
      }
      case 'pause': {
        const retained = (state.pauseSnapshot ?? []).filter(id => state.nodes.some(node => node.id === id && ['paused', 'pausing', 'resuming'].includes(node.status ?? '')) && state.tasks.some(task => task.nodeId === id && ['running', 'paused'].includes(task.status)));
        state.pauseSnapshot = [...new Set([...retained, ...state.nodes.filter(node => state.tasks.some(task => task.nodeId === node.id && task.status === 'running')).map(node => node.id)])];
        for (const node of state.nodes) node.status = state.tasks.some(task => task.nodeId === node.id && task.status === 'running') ? 'pausing' : 'paused';
        this.persist(state);
        for (const task of state.tasks.filter(task => task.status === 'running')) this.interruptTask(state, task);
        this.activity(state, null, null, 'control', '已请求暂停项目节点；开启时只续接本次暂停的执行。'); this.persist(state); break;
      }
      case 'resume': {
        for (const task of state.tasks) if (task.status === 'paused' || task.pauseRequested) task.resumeActionId = actionId ?? randomUUID();
        for (const node of state.nodes) {
          const unfinished = state.tasks.some(task => task.nodeId === node.id && ['running', 'paused', 'queued', 'waiting_source', 'needs_reconciliation'].includes(task.status));
          if (state.pauseSnapshot?.includes(node.id) || !unfinished) this.resumeNode(state, node);
        }
        this.activity(state, null, null, 'control', '已开启暂停时正在执行的节点；其他待处理节点保持原状。'); this.persist(state); void this.pump(state.project.id); break;
      }
      case 'pause_node':
      case 'resume_node': {
        if (command.type === 'resume_node') for (const task of state.tasks.filter(task => task.nodeId === command.nodeId && (task.status === 'paused' || task.pauseRequested))) task.resumeActionId = actionId ?? randomUUID();
        const node = state.nodes.find(node => node.id === command.nodeId); if (!node) throw new Error('节点不存在。');
        if (command.type === 'pause_node') this.pauseNode(state, node);
        else this.resumeNode(state, node);
        this.activity(state, node.id, null, 'control', command.type === 'pause_node' ? '已请求暂停节点。' : node.status === 'blocked' ? '节点执行状态需处理，未重复启动任务。' : '已启用节点。'); this.persist(state); if (command.type === 'resume_node') void this.pump(state.project.id); break;
      }
      case 'stop': {
        this.stopEpochs.set(state.project.id, (this.stopEpochs.get(state.project.id) ?? 0) + 1);
        state.stopRequested = true;
        for (const task of state.tasks.filter(task => task.status === 'running')) task.stopRequested = true;
        for (const task of state.tasks.filter(t => ['queued', 'waiting_source', 'waiting_review', 'paused'].includes(t.status))) { task.status = 'cancelled'; task.finishedAt = now(); task.error = '用户停止本轮，未派发任务已取消。'; }
        for (const h of state.handoffs.filter(h => h.status === 'queued' || h.status === 'waiting_source')) h.status = 'cancelled';
        state.pauseSnapshot = []; for (const node of state.nodes) node.status = state.tasks.some(task => task.nodeId === node.id && task.status === 'running') ? 'pausing' : 'idle';
        state.project.status = state.tasks.some(t => t.status === 'needs_reconciliation') ? 'blocked' : state.tasks.some(t => t.status === 'running') ? 'paused' : 'idle';
        this.activity(state, null, null, 'control', '已停止本轮派发，未执行任务已取消；已发生的操作仍需核对。'); this.persist(state);
        for (const task of state.tasks.filter(task => task.status === 'running')) this.interruptTask(state, task);
        break;
      }
      case 'retry_task': {
        if (command.confirmed !== true) throw new Error('重试前需要明确确认已核对已有操作。');
        const task = state.tasks.find(t => t.id === command.taskId);
        if (!task || !['failed', 'needs_reconciliation'].includes(task.status)) throw new Error('只能重试失败或待核对的任务。');
        if (task.steering === 'sending') throw new Error('引导仍在发送，请等待原生回执。');
        if (!state.nodes.some(node => node.id === task.nodeId)) throw new Error('该任务所属节点已删除，只能查看历史。');
        if (state.tasks.some(t => t.nodeId === task.nodeId && t.status === 'running')) throw new Error('节点已有正在运行的任务。');
        const runtime = await this.runtime(state, state.project.mode);
        this.checkAdmission(state.project.id, admissionEpoch);
        if (state.project.mode === 'codex') {
          await this.refreshAccount(state); this.checkAdmission(state.project.id, admissionEpoch);
          if (!this.currentRuntime(state.project.id, runtime) || !runtime.status.authenticated) throw new Error('请先在设置中登录客户端 Codex 账号，再核对重试。');
        }
        if (task.threadId && state.project.mode === 'codex') {
          const original = await runtime.client.rpc('thread/read', { threadId: task.threadId, includeTurns: false });
          this.checkAdmission(state.project.id, admissionEpoch);
          if (!this.currentRuntime(state.project.id, runtime)) throw new Error('重试所属连接已经结束，请核对原生会话。');
          if (original.thread?.status?.type === 'active') throw new Error('原生会话仍在执行，请先停止并核对。');
          if (task.steering === 'unknown') {
            if (await this.readHistory(state, task.nodeId)) throw new Error('原生历史仍在生成，请等待可核对的记录。');
            this.checkAdmission(state.project.id, admissionEpoch);
          }
        }
        if (!this.currentRuntime(state.project.id, runtime)) throw new Error('重试所属连接已经结束，请核对原生会话。');
        const node = state.nodes.find(n => n.id === task.nodeId);
        if (!node) throw new Error('该任务所属节点已删除，只能查看历史。');
        if (!['failed', 'needs_reconciliation'].includes(task.status) || state.tasks.some(t => t.nodeId === task.nodeId && t.status === 'running')) throw new Error('任务状态已变化，请重新核对后重试。');
        this.commit(state, draft => {
          const original = draft.tasks.find(item => item.id === task.id)!;
          for (const h of draft.handoffs.filter(h => h.sourceTaskId === original.id && h.status !== 'delivered')) {
            h.status = 'cancelled'; const waiting = draft.tasks.find(t => t.id === h.id); if (waiting) { waiting.status = 'cancelled'; waiting.error = '来源已明确重试，旧交接已取消。'; waiting.finishedAt = now(); }
          }
          original.status = 'failed'; original.error = '用户确认后结束本次失败尝试，后续尝试保留为独立记录。'; original.finishedAt = now();
          const next = this.addTask(draft, draft.nodes.find(item => item.id === node.id)!, original.instruction, original.input, 'queued', original.attempt + 1, original.runId);
          next.reviewDependencies = structuredClone(original.reviewDependencies ?? []);
          next.status = this.taskReviewGate(draft, next).state === 'ready' ? 'queued' : 'waiting_review';
          next.incomingMessageId = original.incomingMessageId; next.retryOfTaskId = original.id; next.workContext = structuredClone(original.workContext);
          if (original.nativeInput) next.nativeInput = structuredClone(original.nativeInput);
          const entry = recordInput(draft, next);
          if (next.incomingMessageId) entry.attachments = structuredClone(draft.messages.find(message => message.message_id === next.incomingMessageId)!.attachments);
          addConversation(draft, { id: `retry:${next.id}`, nodeId: next.nodeId, taskId: next.id, threadId: null, turnId: null, itemId: null,
            direction: 'event', source: { kind: 'system' }, controlActionId: actionId ?? randomUUID(), text: retryInstruction, content: { type: 'taskRetry', retryOfTaskId: original.id, text: retryInstruction }, createdAt: next.createdAt });
          this.activity(draft, next.nodeId, next.id, 'control', '用户确认重试，已创建独立接收尝试。');
          const currentNode = draft.nodes.find(item => item.id === node.id)!;
          if (currentNode.status === 'blocked') currentNode.status = 'idle';
          draft.stopRequested = false;
        }); void this.pump(state.project.id); break;
      }
      default: throw new Error('不支持的应用命令。');
    }
    return { snapshot: this.snapshot() };
  }
  private isUserMessage(state: ProjectState, task: StoredTask) {
    return !!task.nativeInput?.length && !task.incomingMessageId && !state.handoffs.some(handoff => handoff.id === task.id) &&
      state.conversation.some(entry => entry.id === `input:${task.id}` && entry.source?.kind === 'user');
  }
  private steeringTarget(state: ProjectState, task: StoredTask) {
    if (state.project.mode !== 'codex' || state.stopRequested || this.storageErrors.has(state.project.id) ||
      task.status !== 'queued' || task.steering || task.turnId || task.retryOfTaskId || task.reviewDependencies?.length ||
      task.workContext?.primary_issue_id || task.workContext?.primary_todo_id || task.workContext?.references?.length || task.workContext?.observed?.length) return;
    const node = state.nodes.find(node => node.id === task.nodeId);
    if (node?.status !== 'running' || reviewDependencies(state, task.nodeId).length ||
      state.tasks.some(other => other.nodeId === task.nodeId && other.status === 'needs_reconciliation')) return;
    const active = state.tasks.find(other => other.nodeId === task.nodeId && other.status === 'running');
    const runtime = this.runtimes.get(state.project.id);
    if (!active?.turnId || !active.threadId || active.threadId !== node.threads.codex || active.pauseRequested || active.stopRequested ||
      !runtime || runtime.mode !== 'codex' || !this.currentRuntime(state.project.id, runtime)) return;
    return { active, runtime, threadId: active.threadId, turnId: active.turnId };
  }
  private async steerNodeMessage(state: ProjectState, command: Extract<AppCommand, { type: 'steer_node_message' }>) {
    const task = state.tasks.find(item => item.id === command.taskId && item.nodeId === command.nodeId);
    if (!task?.nativeInput?.length || !this.isUserMessage(state, task)) throw new Error('找不到此节点的排队消息。');
    if (task.steering) return;
    const target = this.steeringTarget(state, task);
    if (!target || target.active.id !== command.activeTaskId || target.turnId !== command.expectedTurnId) throw new Error('当前轮次已变化或此消息暂不能引导。');
    const { runtime, threadId, turnId } = target;
    const stopEpoch = this.stopEpochs.get(state.project.id) ?? 0;
    const input = task.nativeInput.map(({ mixcatAttachment, ...item }) => item);
    this.commit(state, draft => {
      const waiting = draft.tasks.find(item => item.id === task.id)!;
      // Reserve the message before native I/O so the scheduler cannot send it a second time.
      waiting.steering = 'sending'; waiting.status = 'needs_reconciliation'; waiting.threadId = threadId; waiting.turnId = turnId; waiting.error = null;
      const entry = recordInput(draft, waiting);
      entry.threadId = threadId; entry.turnId = turnId; entry.status = 'steering';
    });
    let failure: unknown;
    try {
      const reply = await runtime.client.rpc('turn/steer', { threadId, expectedTurnId: turnId, clientUserMessageId: task.id, input });
      if (reply?.turnId !== turnId) failure = new Error('原生回执缺少匹配的轮次。');
    } catch (error) { failure = error ?? new Error('未收到引导回执。'); }
    if (!this.currentRuntime(state.project.id, runtime) || state.tasks.find(item => item.id === task.id)?.steering !== 'sending') return;
    this.commit(state, draft => {
      const waiting = draft.tasks.find(item => item.id === task.id)!;
      if (failure === undefined) { confirmSteeredMessage(draft, waiting); return; }
      const error = failure as { outcome?: string; code?: number | string };
      const entry = recordInput(draft, waiting);
      if (error.outcome === 'not-sent' || typeof error.code === 'number') {
        const stopped = draft.stopRequested || (this.stopEpochs.get(state.project.id) ?? 0) !== stopEpoch;
        waiting.steering = undefined; waiting.status = stopped ? 'cancelled' : 'queued';
        waiting.threadId = null; waiting.turnId = null; waiting.finishedAt = stopped ? now() : null;
        waiting.error = stopped ? '本轮已停止，未送达的消息已取消。' : `引导未送达，消息仍在排队。${String(failure)}`;
        entry.threadId = null; entry.turnId = null; entry.status = waiting.status; entry.completedAt = waiting.finishedAt;
      } else {
        waiting.steering = 'unknown'; waiting.error = `引导结果尚未确认，请核对原生记录。${String(failure)}`;
        entry.status = 'needs_reconciliation';
      }
    });
    void this.pump(state.project.id);
  }
  private pauseNode(state: ProjectState, node: StoredNode) {
    const task = state.tasks.find(task => task.nodeId === node.id && task.status === 'running');
    node.status = task ? 'pausing' : 'paused';
    if (task) this.interruptTask(state, task);
  }
  private resumeNode(state: ProjectState, node: StoredNode) {
    const active = state.tasks.find(task => task.nodeId === node.id && task.status === 'running');
    if (this.nodeNeedsReconciliation(state, node.id, !!active)) { node.status = 'blocked'; return; }
    node.status = active ? active.pauseRequested ? 'resuming' : active.turnId ? 'running' : 'starting'
      : state.tasks.some(task => task.nodeId === node.id && task.status === 'paused') ? 'resuming' : 'idle';
    this.refreshNodeStatus(state, node);
  }
  private interruptTask(state: ProjectState, task: StoredTask) {
    if (task.status !== 'running' || task.pauseRequested || !task.turnId || !task.threadId) return;
    const runtime = this.runtimes.get(state.project.id); if (!runtime?.status.connected) return;
    const turnId = task.turnId;
    task.pauseRequested = true; this.persist(state);
    this.detached(state.project.id, runtime.client.rpc('turn/interrupt', { threadId: task.threadId, turnId }).catch(error => {
      if (!this.currentRuntime(state.project.id, runtime) || task.status !== 'running' || task.turnId !== turnId) return;
      task.status = 'needs_reconciliation'; task.error = `暂停结果尚未确认，请核对原生会话：${error instanceof Error ? error.message : String(error)}`;
      const node = state.nodes.find(node => node.id === task.nodeId); if (node) node.status = 'blocked';
      this.activity(state, task.nodeId, task.id, 'error', task.error); this.persist(state);
    }));
  }
  private async runtime(state: ProjectState, mode: 'codex' | 'demo'): Promise<Runtime> {
    if (this.closed) throw new Error('应用后台已关闭。');
    const connecting = this.connectingRuntimes.get(state.project.id);
    if (connecting) {
      if (connecting.mode !== mode) throw new Error('项目正在连接另一种执行环境。');
      return connecting.promise;
    }
    const promise = this.connectRuntime(state, mode);
    this.connectingRuntimes.set(state.project.id, { mode, promise });
    try { return await promise; }
    finally { if (this.connectingRuntimes.get(state.project.id)?.promise === promise) this.connectingRuntimes.delete(state.project.id); }
  }
  private currentRuntime(projectId: string, runtime: Runtime) { return !this.closed && !this.deletingProjects.has(projectId) && !this.resettingProjects.has(projectId) && this.states.has(projectId) && this.runtimes.get(projectId) === runtime && runtime.status.connected; }
  private closeRuntime(runtime: Runtime, retryFailed = false): Promise<void> {
    if (retryFailed && runtime.closeFailed) { runtime.closePromise = undefined; runtime.closeFailed = false; }
    if (!runtime.closePromise) {
      runtime.closePromise = runtime.close(retryFailed);
      // Retain failed ownership for explicit shutdown and project deletion retries.
      void runtime.closePromise.then(() => this.ownedRuntimes.delete(runtime), () => { runtime.closeFailed = true; });
    }
    return runtime.closePromise;
  }
  private async connectRuntime(state: ProjectState, mode: 'codex' | 'demo'): Promise<Runtime> {
    const existing = this.runtimes.get(state.project.id);
    if (existing?.mode === mode && existing.status.connected) return existing;
    if (existing && existing.mode !== mode && (state.humanReviews.some(review => review.status === 'pending') || state.tasks.some(task => ['running', 'paused', 'queued', 'waiting_source', 'waiting_review', 'needs_reconciliation'].includes(task.status)))) throw new Error('当前项目还有未完成任务，不能切换原生与演练环境。');
    if (existing) {
      this.runtimes.delete(state.project.id);
      for (const [key, request] of this.requests) if (request.projectId === state.project.id) this.requests.delete(key);
      await this.closeRuntime(existing);
    }
    if (this.closed || this.deletingProjects.has(state.project.id) || this.resettingProjects.has(state.project.id) || this.states.get(state.project.id) !== state) throw new Error('项目已移除或运行环境正在关闭。');
    const home = projectDirectory(state.project.root, '.mixcat', 'codex');
    let runtime: Runtime;
    const current = () => !this.closed && !this.deletingProjects.has(state.project.id) && !this.resettingProjects.has(state.project.id) && this.states.get(state.project.id) === state && this.runtimes.get(state.project.id) === runtime;
    const host = createNativeRuntime({ executable: this.options.executable, home, cwd: state.project.root, mode, account: this.account,
      nativeFactory: this.options.nativeFactory, isCurrent: current, onStatus: () => this.emit(),
      onEvent: event => { if (!this.storageErrors.has(state.project.id)) { try { this.onNativeEvent(state.project.id, event); } catch (error) { this.storageFailure(state.project.id, error); } } },
      onDisconnect: error => { try { this.onDisconnect(state.project.id, error); } catch (caught) { this.storageFailure(state.project.id, caught); } },
      onRequest: request => {
        const node = state.nodes.find(node => node.threads[mode] === request.params?.threadId);
        const kind = classifyNativeRequest(request);
        if (kind === 'unsupported') {
          try { this.activity(state, node?.id ?? null, null, 'unsupported-native-request', `原生宿主能力尚未接入：${request.method}；已返回不支持。`); this.persist(state); }
          catch (error) { this.storageFailure(state.project.id, error); }
          return;
        }
        const key = randomUUID();
        this.requests.set(key, { ...request, key, projectId: state.project.id, nodeId: node?.id ?? null, ...(kind === 'question' && { receivedAt: now() }) });
        this.emit();
      },
    });
    runtime = { ...host, mode, projectId: state.project.id };
    this.ownedRuntimes.add(runtime);
    this.runtimes.set(state.project.id, runtime);
    try { await runtime.connect(); return runtime; }
    catch (error) { await this.closeRuntime(runtime); throw error; }
  }
  private async readHistory(state: ProjectState, nodeId: string) {
    const node = [...state.nodes, ...(state.archivedNodes ?? [])].find(node => node.id === nodeId); if (!node) throw new Error('节点不存在。');
    const threadId = node.threads[state.project.mode]; if (!threadId) return;
    // Preparation owns the Codex runtime; demo history remains in the stored snapshot.
    if (this.templateSetups.has(state.project.id) && state.project.mode !== 'codex') return true;
    const before = new Map(state.conversation.map(entry => [entry.id, JSON.stringify(entry)]));
    const runtime = await this.runtime(state, state.project.mode);
    // An invalidated connection cannot confirm that the history was read.
    if (!this.currentRuntime(state.project.id, runtime)) return true;
    // Fresh Threads may have no durable history until the first turn finishes.
    if (runtime.freshThreads?.has(threadId)) return true;
    let confirmedSteering = false;
    const importItem = (turnId: string, item: any, startedAtMs?: number | null, completedAtMs?: number | null) => {
      if (!item || typeof item.id !== 'string' || typeof item.type !== 'string') return;
      const task = state.tasks.find(task => !task.steering && task.threadId === threadId && (task.turnId === turnId || task.previousTurnIds?.includes(turnId)));
      const steered = steeredTaskForItem(state, node.id, threadId, turnId, item);
      const existing = steered ? state.conversation.find(entry => entry.id === `input:${steered.id}`)
        : state.conversation.find(entry => (entry.threadId === threadId && entry.turnId === turnId && entry.itemId === item.id) || entry.id === `native:${threadId}:${turnId}:${item.id}` || (item.type === 'userMessage' && entry.id === `input:${task?.id}` && entry.itemId === null));
      if (existing && before.get(existing.id) !== JSON.stringify(existing)) return;
      if (steered && steered.steering !== 'accepted') confirmedSteering = true;
      const timestamp = typeof startedAtMs === 'number' && Number.isFinite(startedAtMs) ? new Date(startedAtMs).toISOString() : '';
      const entry = nativeItem(state, node.id, threadId, turnId, item, task, completedAtMs != null || task?.status === 'completed', timestamp, true);
      if (completedAtMs != null) entry.completedAt = new Date(completedAtMs).toISOString();
    };
    let cursor: string | undefined; const seen = new Set<string>();
    try {
      do {
        const page = await runtime.client.rpc('thread/items/list', { threadId, sortDirection: 'asc', limit: 100, ...(cursor ? { cursor } : {}) });
        if (!this.currentRuntime(state.project.id, runtime)) return true;
        if (!Array.isArray(page.data)) throw Object.assign(new Error('历史分页不可用。'), { code: -32601 });
        for (const entry of page.data) importItem(entry.turnId, entry.item, entry.startedAtMs, entry.completedAtMs);
        cursor = typeof page.nextCursor === 'string' && page.nextCursor ? page.nextCursor : undefined;
        if (cursor && seen.has(cursor)) throw new Error('原生历史返回了重复分页游标。');
        if (cursor) seen.add(cursor);
      } while (cursor);
    } catch (error) {
      if (!this.currentRuntime(state.project.id, runtime)) return true;
      if ((error as any).code !== -32601 && !String(error).includes('Unsupported deterministic demo method')) throw error;
      const result = await runtime.client.rpc('thread/read', { threadId, includeTurns: true });
      if (!this.currentRuntime(state.project.id, runtime)) return true;
      for (const turn of result.thread?.turns ?? []) for (const item of turn.items ?? []) importItem(turn.id, item, turn.startedAt == null ? null : turn.startedAt * 1000, turn.completedAt == null ? null : turn.completedAt * 1000);
    }
    this.persist(state);
    if (confirmedSteering) void this.pump(state.project.id);
  }
  private async refreshAccount(state: ProjectState) {
    const runtime = this.runtimes.get(state.project.id)!;
    if (!this.currentRuntime(state.project.id, runtime)) return;
    await runtime.ensureAccount();
  }
  private async pump(projectId: string) {
    if (this.closed || this.storageErrors.has(projectId)) return;
    const state = this.state(projectId);
    if (state.stopRequested) return;
    let runnable = false, changed = false;
    for (const task of state.tasks.filter(task => ['queued', 'paused'].includes(task.status))) {
      const node = state.nodes.find(node => node.id === task.nodeId);
      if (!node || ['paused', 'pausing'].includes(node.status ?? '') || this.pumping.has(`${projectId}:${node.id}`)) continue;
      const before = JSON.stringify(task.reviewDependencies);
      if (this.taskReviewGate(state, task).state === 'ready') runnable = true;
      else {
        if (task.status === 'queued') { task.status = 'waiting_review'; changed = true; }
        if (node.status === 'resuming') { node.status = 'blocked'; changed = true; }
      }
      changed ||= before !== JSON.stringify(task.reviewDependencies);
    }
    if (changed) this.persist(state);
    if (!runnable) return;
    if (state.project.mode === 'codex' && !this.account.status.authenticated) {
      try { await this.account.restore(); } catch { return; }
      if (this.closed || this.storageErrors.has(projectId) || state.stopRequested || !this.account.status.authenticated) return;
    }
    await Promise.all(state.nodes.map(async node => {
      const key = `${projectId}:${node.id}`;
      if (node.status === 'paused' || node.status === 'pausing') return;
      if (this.pumping.has(key) || state.tasks.some(task => task.nodeId === node.id && ['running', 'needs_reconciliation'].includes(task.status))) return;
      const task = state.tasks.find(task => task.nodeId === node.id && task.status === 'paused') ?? state.tasks.find(task => task.nodeId === node.id && ['queued', 'waiting_source'].includes(task.status)); if (!task || !['queued', 'paused'].includes(task.status)) return;
      if (this.taskReviewGate(state, task).state !== 'ready') {
        if (task.status === 'queued') task.status = 'waiting_review';
        if (node.status === 'resuming') node.status = 'blocked';
        this.persist(state); return;
      }
      if (task.status !== 'paused' && !task.nativeInput && state.tasks.filter(item => item.runId === task.runId && item.threadId).length >= state.maxSteps) {
        node.status = 'blocked'; if (!state.activities.some(activity => activity.taskId === task.id && activity.kind === 'limit')) this.activity(state, task.nodeId, task.id, 'limit', `达到本次任务链 ${state.maxSteps} 轮上限，等待人工检查。`); this.persist(state); return;
      }
      this.pumping.add(key); try { await this.dispatch(state, node, task, key); } catch (error) { this.storageFailure(projectId, error); this.pumping.delete(key); }
    })).catch(error => this.storageFailure(projectId, error));
  }
  private async dispatch(state: ProjectState, node: StoredNode, task: StoredTask, key: string) {
    const projectId = state.project.id;
    let runtime: Runtime | undefined;
    const pendingStatus = task.status;
    let checkingAccount = false, awaitingAccount = false;
    const retainPending = () => {
      awaitingAccount = true; task.status = pendingStatus; node.status = pendingStatus === 'paused' ? 'paused' : 'idle'; this.persist(state);
    };
    const previousTurnId = task.turnId;
    const continuing = pendingStatus === 'paused' && !!task.turnId || !!task.previousTurnIds?.length;
    if (pendingStatus === 'paused' && task.turnId) { task.previousTurnIds = [...new Set([...(task.previousTurnIds ?? []), task.turnId])]; task.turnId = null; }
    task.status = 'running'; task.pauseRequested = false; task.error = null; task.finishedAt = null; node.status = 'starting'; this.persist(state);
    const haltBeforeTurn = () => {
      this.requireStorage(projectId);
      if (!task.stopRequested && !state.stopRequested && !['pausing', 'paused'].includes(node.status ?? 'idle')) {
        if (this.taskReviewGate(state, task).state === 'ready') return false;
        task.status = continuing ? 'paused' : 'waiting_review'; task.error = '等待人工核对：依赖尚未通过或版本已经变化。';
        if (continuing) task.turnId = previousTurnId;
        node.status = continuing ? 'blocked' : 'idle'; awaitingAccount = true; this.persist(state); return true;
      }
      task.status = task.stopRequested || state.stopRequested ? 'cancelled' : 'paused';
      node.status = task.status === 'paused' ? 'paused' : 'idle';
      if (task.status === 'cancelled') { task.finishedAt = now(); task.error = '用户在原生轮次启动前停止本轮。'; }
      this.persist(state); return true;
    };
    const validateBeforeNative = async () => {
      if (haltBeforeTurn()) return false;
      try {
        for (const dependency of task.reviewDependencies ?? []) {
          const review = state.humanReviews.find(review => review.id === dependency.reviewId && review.version === dependency.version);
          if (review) await validateReviewMaterials(state.project.root, state, review);
        }
      } catch (error) {
        if (haltBeforeTurn()) return false;
        task.status = continuing ? 'paused' : 'waiting_review'; task.error = `等待人工核对材料：${error instanceof Error ? error.message : String(error)}`;
        if (continuing) task.turnId = previousTurnId;
        node.status = continuing ? 'blocked' : 'idle'; awaitingAccount = true; this.persist(state); return false;
      }
      return !haltBeforeTurn() && !!runtime && this.currentRuntime(projectId, runtime);
    };
    try {
      runtime = await this.runtime(state, task.mode ?? state.project.mode);
      if (!this.currentRuntime(projectId, runtime) || haltBeforeTurn()) return;
      if (runtime.mode === 'codex') {
        checkingAccount = true;
        await this.refreshAccount(state);
        if (!this.currentRuntime(projectId, runtime) || haltBeforeTurn()) return;
        if (!runtime.status.authenticated) { retainPending(); return; }
        checkingAccount = false;
      }
      const identity = this.nodeIdentity(projectId, node.id);
      const config: Record<string, unknown> = { mcp_servers: { mixcat: { url: this.gateway.url, http_headers: { Authorization: `Bearer ${identity.token}` }, enabled: true, required: true,
        default_tools_approval_mode: 'approve',
        startup_timeout_sec: 20, tool_timeout_sec: 30 } } };
      const mode = task.mode ?? state.project.mode;
      if (mode === 'codex' && task.nodeSnapshot.plugins?.length) await ensureSelectedPlugins(runtime.client, state.project.root, task.nodeSnapshot.plugins);
      if (mode === 'codex' && task.nodeSnapshot.skills?.some(skill => /(?:^|:)gitnexus(?:-|$)/i.test(skill.name))) {
        const host = await loadHostMcpServers(this.options.executable, state.project.root, ['gitnexus']);
        Object.assign(config.mcp_servers as object, host.servers);
        for (const error of host.errors) this.activity(state, node.id, task.id, 'capability', error);
      }
      if (!this.currentRuntime(projectId, runtime) || haltBeforeTurn()) return;
      if (mode === 'codex' && process.platform === 'win32') {
        const readiness = await runtime.client.rpc('windowsSandbox/readiness', {});
        if (!this.currentRuntime(projectId, runtime) || haltBeforeTurn()) return;
        if (readiness.status === 'notConfigured') config['windows.sandbox'] = 'unelevated';
      }
      let threadId = task.threadId ?? node.threads[mode];
      let reasoningEffort = task.nodeSnapshot.reasoningEffort ?? undefined;
      let models: ModelCapability[] = [];
      const previous = state.tasks.findLast(item => item.id !== task.id && item.threadId === threadId && item.provenance);
      if (mode === 'codex' && !reasoningEffort) {
        try {
          models = await loadModels(runtime.client);
          reasoningEffort = workflowDefaultReasoningEffort(models.find(model => model.id === task.nodeSnapshot.model));
        } catch { /* Older native catalogs may not expose reasoning metadata. */ }
        if (!this.currentRuntime(projectId, runtime) || haltBeforeTurn()) return;
      }
      if (reasoningEffort) config.model_reasoning_effort = reasoningEffort;
      const toolCatalogs = runtime.toolCatalogs ??= new Map<string, string>();
      const toolCatalog = JSON.stringify([identity.token, identity.edges]);
      const developerInstructions = `你是 mixcat 项目节点「${task.nodeSnapshot.name}」。\n项目方向和范围通过与用户持续沟通确认，并可随沟通调整。项目名称和历史目标描述不构成固定业务限制；需求不清楚时继续向用户澄清，不要求用户先修改项目配置才能沟通。\n职责：${task.nodeSnapshot.instructions}\n${task.nodeSnapshot.planId ? `当前节点配置的活动计划为 .planning/${task.nodeSnapshot.planId}/，它优先于职责文本中提到的初始默认计划。是否自动注入以真实 hook 记录为准；未注入时显式读取该路径。\n` : ''}用户可自由与本节点交流，正常回复即可完成本轮。通过 get_project_context 查询职责与条件；跨节点发送只使用本节点动态提供的 edge_ 条件边工具，其描述就是工作流条件，目标已绑定。发送仅受理消息，不结束当前 Turn，也不表示对方已执行。来信来源和 incoming_message 可在上下文中查询；回复也使用已有条件边工具并用 reply_to 关联原消息，普通输出不会自动发送。需要等待答复时正常结束当前 Turn，回复会按 FIFO 在本节点原 Thread 开启新 Turn；没有阻塞式 wait，也不需要暂停节点。收到回复不要求再次求助或答复；不要假定固定下一步或强制审查。普通会话结束只完成当前执行，不表示整个项目已验收。complete_task 保留成果或阻塞报告语义。旧职责或历史中提及的 send_message/handoff 已由动态条件边工具替代。输入输出不要求固定格式。`;
      const session = { cwd: state.project.root, config, developerInstructions: `${developerInstructions}${task.nodeSnapshot.tools.includes('request_review') ? `\n${questionInstructions}` : ''}${identity.comfy ? `\n${comfyInstructions}` : ''}`, sandbox: 'workspace-write', approvalPolicy: 'on-request', ...(task.nodeSnapshot.model ? { model: task.nodeSnapshot.model } : {}) };
      const bindPlanning = (id: string) => {
        if (mode !== 'codex' || !existsSync(join(state.project.root, '.mixcat', 'planning', 'adapter.py'))) return;
        try {
          bindPlanningThread(state.project.root, id, task.nodeSnapshot.planId);
          if (!task.nodeSnapshot.planId) this.activity(state, node.id, task.id, 'capability', '计划上下文已跳过：未选择计划，当前会话不绑定计划。');
        } catch (error) {
          if (!(error instanceof PlanningBindingSkippedError)) throw new Error(`无法确认计划绑定安全，已停止本次派发：${error instanceof Error ? error.message : String(error)}`, { cause: error });
          this.activity(state, node.id, task.id, 'capability', `计划上下文已跳过：${error.message}`);
        }
      };
      let sessionResult: any;
      if (!await validateBeforeNative()) return;
      if (threadId) {
        // Loaded native Threads keep their old tool catalog across resume.
        if (mode === 'codex' && toolCatalogs.has(threadId) && toolCatalogs.get(threadId) !== toolCatalog) {
          await runtime.client.rpc('thread/unsubscribe', { threadId });
          if (!this.currentRuntime(projectId, runtime) || haltBeforeTurn()) return;
        }
        bindPlanning(threadId); sessionResult = await runtime.client.rpc('thread/resume', { threadId, excludeTurns: true, ...session });
      }
      else { sessionResult = await runtime.client.rpc('thread/start', session); if (!this.currentRuntime(projectId, runtime)) return; threadId = sessionResult.thread.id; node.threads[mode] = threadId; if (threadId) { (runtime.freshThreads ??= new Set()).add(threadId); bindPlanning(threadId); } }
      if (!this.currentRuntime(projectId, runtime)) return;
      if (!threadId) throw new Error('Codex 没有返回会话标识。');
      if (mode === 'codex' && !task.nodeSnapshot.model && !task.nodeSnapshot.reasoningEffort) {
        reasoningEffort = workflowDefaultReasoningEffort(models.find(model => model.id === sessionResult.model));
      }
      if (mode === 'codex' && !reasoningEffort && (previous?.nodeSnapshot.reasoningEffort || previous?.provenance?.resolvedReasoningEffort)) throw new Error('无法确认模型的默认思考强度，请刷新模型目录或明确选择思考强度后重试。');
      toolCatalogs.set(threadId, toolCatalog);
      task.provenance = executionProvenance(state.project.root, task.nodeSnapshot, runtime.status.native);
      task.provenance.actualModel = typeof sessionResult.model === 'string' ? sessionResult.model : null;
      task.provenance.resolvedReasoningEffort = reasoningEffort ?? null;
      nativeItem(state, node.id, threadId, '', { id: `provenance:${task.id}:${task.attempt}:${(task.resumeCount ?? 0) + (continuing ? 1 : 0)}`, type: 'executionProvenance', text: `执行来源：请求模型 ${task.provenance.requestedModel ?? '原生默认'}；原生模型回执 ${task.provenance.actualModel ?? '未知'}；Codex ${task.provenance.native.version ?? '版本未知'}。`, ...task.provenance }, task, true, now());
      if (mode === 'codex' && sessionResult.sandbox) {
        nativeItem(state, node.id, threadId, '', { id: `session:${task.id}`, type: 'sessionConfiguration', text: sessionResult.sandbox.type === 'readOnly' ? '原生会话当前仍为只读；文件修改能力尚未启用。' : `原生会话权限：${sessionResult.sandbox.type}；审批策略：${sessionResult.approvalPolicy ?? '原生默认'}`, cwd: sessionResult.cwd ?? state.project.root, model: sessionResult.model ?? task.nodeSnapshot.model ?? null, sandbox: sessionResult.sandbox, approvalPolicy: sessionResult.approvalPolicy, activePermissionProfile: sessionResult.activePermissionProfile ?? null }, task, true, now());
      }
      task.threadId = threadId; this.persist(state);
      const buffered = runtime.unboundHooks?.filter(event => event.params?.threadId === threadId) ?? [];
      runtime.unboundHooks = runtime.unboundHooks?.filter(event => event.params?.threadId !== threadId);
      for (const event of buffered) this.onNativeEvent(projectId, event);
      if (!await validateBeforeNative()) return;
      const input: NativeInput[] = continuing ? [{ type: 'text', text: task.terminal
        ? '用户已启用这个暂停的节点。当前任务已有已受理的交接或完成结果，请保留该结果，仅核对当前会话并完成本轮收尾；不要重新提交交接、重新执行已经完成的工具或外部操作。'
        : '用户已启用这个暂停的节点。请基于当前会话历史继续尚未完成的任务，先核对已经执行的步骤和结果；不要从头重做，不要重复已经完成的工具或外部操作。', text_elements: [] }]
        : task.nativeInput ? structuredClone(task.nativeInput) : [{ type: 'text', text: `${task.instruction}\n\n输入交接内容：\n${JSON.stringify(task.input, null, 2)}`, text_elements: [] }];
      if (!continuing && task.retryOfTaskId) input.push({ type: 'text', text: retryInstruction, text_elements: [] });
      for (const skill of task.nodeSnapshot.skills ?? []) if (!input.some(item => item.type === 'skill' && item.path === skill.path)) input.push({ type: 'skill', name: skill.name, path: skill.path });
      for (const plugin of task.nodeSnapshot.plugins ?? []) if (!input.some(item => item.type === 'mention' && item.path === `plugin://${plugin.id}`)) input.push({ type: 'mention', name: plugin.name, path: `plugin://${plugin.id}` });
      if (continuing) { task.resumeCount = (task.resumeCount ?? 0) + 1; recordContinuation(state, task, input); this.persist(state); }
      const nativeInput = input.map(({ mixcatAttachment, ...item }) => item);
      const response = await runtime.client.rpc('turn/start', { threadId, input: nativeInput, ...(task.nodeSnapshot.model ? { model: task.nodeSnapshot.model } : {}), ...(reasoningEffort ? { effort: reasoningEffort } : {}) });
      if (!this.currentRuntime(projectId, runtime)) return;
      if (this.storageErrors.has(projectId)) { this.interruptUncertain(state, task, response.turn?.id); return; }
      const turnId = response.turn?.id; if (!turnId) throw Object.assign(new Error('原生启动结果缺少轮次，需要核对。'), { outcome: 'unknown' });
      if (task.turnId && task.turnId !== turnId) throw Object.assign(new Error('原生轮次关联发生冲突。'), { outcome: 'unknown' });
      task.turnId = turnId;
      const entry = continuing ? recordContinuation(state, task, input) : recordInput(state, task); entry.threadId = threadId; entry.turnId = turnId; entry.status = task.status;
      const incoming = state.handoffs.find(h => h.id === task.id); if (incoming) incoming.status = 'delivered';
      if (task.status === 'running') {
        if (['pausing'].includes(node.status)) this.interruptTask(state, task);
        else if (!['resuming'].includes(node.status)) node.status = 'running';
      }
      this.persist(state);
    } catch (error) {
      if (runtime && !this.currentRuntime(projectId, runtime)) return;
      if (this.storageErrors.has(projectId)) return;
      if (checkingAccount) { if (!haltBeforeTurn()) retainPending(); return; }
      runtime?.freshThreads?.delete(task.threadId ?? node.threads[task.mode ?? state.project.mode] ?? '');
      task.status = (error as any).outcome === 'unknown' ? 'needs_reconciliation' : 'failed'; task.error = error instanceof Error ? error.message : String(error); node.status = 'blocked'; this.updateStatus(state); this.activity(state, task.nodeId, task.id, 'error', task.error); this.persist(state);
    } finally { this.pumping.delete(key); if (!awaitingAccount && task.status !== 'running') queueMicrotask(() => void this.pump(projectId)); }
  }
  private refreshNodeStatus(state: ProjectState, node: StoredNode) {
    const tasks = state.tasks.filter(task => task.nodeId === node.id);
    const active = tasks.find(task => task.status === 'running');
    const paused = node.status === 'paused' || node.status === 'pausing' || node.status === 'resuming';
    if (this.nodeNeedsReconciliation(state, node.id, !!active || paused)) { node.status = 'blocked'; return; }
    if (paused || node.status === 'blocked') return;
    node.status = active ? active.turnId ? 'running' : 'starting' : tasks.some(task => task.status === 'paused') ? 'paused'
      : state.humanReviews.some(review => review.kind === 'question' && review.nodeId === node.id && review.status === 'pending') ? 'blocked'
      : tasks.some(task => task.status === 'queued' || task.status === 'waiting_source') ? 'queued'
      : tasks.at(-1)?.status === 'failed' || tasks.at(-1)?.terminal?.kind === 'blocked' ? 'blocked'
      : tasks.at(-1)?.status === 'completed' ? 'completed' : 'idle';
  }
  private nodeNeedsReconciliation(state: ProjectState, nodeId: string, deferSteering: boolean) {
    return state.tasks.some(task => task.nodeId === nodeId && task.status === 'needs_reconciliation' && (!task.steering || task.steering === 'unknown' && !deferSteering));
  }
  private updateStatus(state: ProjectState) {
    for (const node of state.nodes) this.refreshNodeStatus(state, node);
    state.project.status = state.nodes.some(node => ['running', 'starting', 'resuming'].includes(node.status ?? '')) ? 'running'
      : state.nodes.some(node => node.status === 'pausing') ? 'pausing'
      : state.nodes.some(node => node.status === 'blocked') ? 'blocked'
      : state.nodes.some(node => node.status === 'queued') ? 'running'
      : state.tasks.some(task => task.status === 'waiting_review') || (!state.stopRequested && state.reviewPolicy.checkpoints.some(point => point.requiredForNodeIds.length && reviewGate(state, reviewDependencies(state, point.requiredForNodeIds[0])).state !== 'ready')) ? 'blocked'
      : state.nodes.some(node => node.status === 'paused') ? 'paused'
      : state.stopRequested || !state.tasks.length ? 'idle' : 'completed';
  }
  private bindReplayCall(state: ProjectState, collection: 'messages' | 'workflowReceipts' | 'humanReviews', index: number, context: McpCallContext) {
    if (hasReceiptCall(state[collection][index], context)) return;
    try {
      this.commit(state, draft => {
        (draft[collection][index].replayCalls ??= []).push({ threadId: context.threadId, turnId: context.turnId, callId: context.callId });
      });
    } catch (error) { throw new WorkflowError('STORAGE_UNAVAILABLE', error instanceof Error ? error.message : String(error)); }
  }
  private messageReplay(state: ProjectState, input: SendMessageInput, context: McpCallContext): MessageReceipt | null {
    const receipt = findMessageReceipt(state, context.identity.nodeId, input, context);
    if (receipt) this.bindReplayCall(state, 'messages', state.messages.findIndex(message => message.message_id === receipt.message_id), context);
    return receipt;
  }
  private workflowReplay(state: ProjectState, input: WorkflowEditInput, context: McpCallContext): WorkflowEditReceipt | null {
    const receipt = findWorkflowReceipt(state, context.identity.nodeId, input, context);
    if (receipt) this.bindReplayCall(state, 'workflowReceipts', state.workflowReceipts.findIndex(item => item.nodeId === context.identity.nodeId && item.request.request_id === input.request_id), context);
    return receipt;
  }
  private async sendNodeMessage(state: ProjectState, args: Record<string, unknown>, context: McpCallContext): Promise<MessageReceipt> {
    const input = parseMessageInput(args), nodeId = context.identity.nodeId;
    const boundEdge = context.edge;
    const replay = () => {
      const previous = boundEdge && state.messages.find(message => message.fromNodeId === nodeId && message.request.request_id === input.request_id && message.edgeSnapshot?.id === boundEdge.id);
      // Replays retain the accepted binding even after the edge is edited.
      if (previous) { input.to_node_id = previous.toNodeId; input.route = previous.request.route; }
      return this.messageReplay(state, input, context);
    };
    const identity = this.identities.get(context.identity.token)!;
    const source = this.messageSource(state, context);
    if (!context.threadId || !context.turnId || !context.callId) throw new WorkflowError('PERMISSION_DENIED', '发送需要原生会话、轮次和调用标识。');
    const accepted = replay(); if (accepted) return accepted;
    const assertIdentity = () => {
      if (this.closed || this.identities.get(identity.token) !== identity || this.states.get(identity.projectId) !== state || (!boundEdge && !identity.tools.includes('send_message'))) throw new WorkflowError('PERMISSION_DENIED', 'MCP 身份无效或已撤销。');
      this.messageSource(state, context);
    };
    const validate = () => {
      assertIdentity();
      const live = this.messageSource(state, context), node = state.nodes.find(node => node.id === nodeId);
      if (!live || live !== source || live.status !== 'running' || live.turnId !== context.turnId || live.terminal || live.pauseRequested || live.stopRequested || state.stopRequested || !node || !['starting', 'running', 'resuming'].includes(node.status ?? '')) throw new WorkflowError('SOURCE_NOT_ACTIVE', '来源任务已结束、提交终结动作或正在暂停或停止。');
      const target = state.nodes.find(node => node.id === input.to_node_id);
      if (!target || target.id === nodeId) throw new WorkflowError('TARGET_UNAVAILABLE', '请选择本项目中其他可接收消息的节点。');
      const reply = input.reply_to ? state.messages.find(message => message.message_id === input.reply_to) : undefined;
      if (input.reply_to && (!reply || reply.toNodeId !== nodeId || reply.fromNodeId !== target.id)) throw new WorkflowError('INVALID_REPLY', '回复必须由原目标节点发送给原来源节点。');
      const edge = boundEdge ?? (input.route ? state.edges.find(edge => edge.id === input.route!.edge_id) : undefined);
      if (!boundEdge && input.route && (!edge || edge.sourceNodeId !== nodeId || edge.targetNodeId !== target.id || edge.revision !== input.route.edge_revision)) throw new WorkflowError('ROUTE_CHANGED', '关联条件已变化，请重新读取后选择。');
      return { source: live, target, edge };
    };
    const replayAfterPreparation = () => { assertIdentity(); return replay(); };
    validate();
    let attachments;
    try { attachments = await prepareMessageAttachments(state.project.root, state, input.attachments!); }
    catch (error) {
      const accepted = replayAfterPreparation(); if (accepted) return accepted;
      throw new McpError(ErrorCode.InvalidParams, `附件准备失败：${error instanceof Error ? error.message : String(error)}`);
    }
    const preparedReplay = replayAfterPreparation(); if (preparedReplay) return preparedReplay;
    const current = validate(), { target, edge } = current;
    const inherited = input.reply_to ? state.messages.find(message => message.message_id === input.reply_to)?.workContext : current.source.workContext;
    const work = input.work_context ?? (inherited ? { ...(inherited.primary_issue_id !== undefined ? { primary_issue_id: inherited.primary_issue_id } : { primary_todo_id: inherited.primary_todo_id }), references: inherited.references } : undefined);
    let workContext: ReturnType<typeof captureWorkContext> | undefined;
    try { if (work) workContext = captureWorkContext(state, work, input.work_context === undefined); }
    catch (error) { throw new McpError(ErrorCode.InvalidParams, error instanceof Error ? error.message : String(error)); }
    let receipt!: MessageReceipt;
    try {
      this.commit(state, draft => {
        const body = typeof input.content === 'string' ? input.content : JSON.stringify(input.content, null, 2);
        const next = this.addTask(draft, draft.nodes.find(node => node.id === target.id)!, body, input.content, 'queued', 1, current.source.runId);
        if (workContext) next.workContext = workContext;
        const messageId = randomUUID();
        next.incomingMessageId = messageId;
        next.nativeInput = [{ type: 'text', text: `来自节点「${current.source.nodeSnapshot.name}」的协作消息（${messageId}）${input.reply_to ? `，回复消息 ${input.reply_to}` : ''}。来源节点输入，保留原始内容于消息记录。\n\n${body}`, text_elements: [] }, ...messageAttachmentInput(state.project.root, attachments)];
        receipt = { accepted: true, message_id: messageId, target_task_id: next.id, accepted_at: now() };
        draft.messages.push({ ...receipt, request: input, fromNodeId: nodeId, fromName: current.source.nodeSnapshot.name, toNodeId: target.id, toName: target.name, sourceTaskId: current.source.id,
          threadId: context.threadId, turnId: context.turnId, callId: context.callId, attachments, edgeSnapshot: edge ? structuredClone(edge) : null, ...(next.workContext ? { workContext: next.workContext } : {}) });
        recordInput(draft, next).attachments = structuredClone(attachments);
        addConversation(draft, { id: `sent:${messageId}`, nodeId, taskId: current.source.id, threadId: context.threadId, turnId: context.turnId, itemId: null,
          direction: 'event', source: { kind: 'node', nodeId, name: current.source.nodeSnapshot.name }, messageId, replyTo: input.reply_to ?? null,
          content: { type: 'messageSent', receipt, toNodeId: target.id, toName: target.name, reason: input.reason }, text: `发送至「${target.name}」：${input.reason}`, createdAt: receipt.accepted_at, status: 'completed' });
      });
    } catch (error) { throw new WorkflowError('STORAGE_UNAVAILABLE', error instanceof Error ? error.message : String(error)); }
    void this.pump(state.project.id); return receipt;
  }
  private async requestReview(state: ProjectState, args: Record<string, unknown>, context: McpCallContext): Promise<ReviewReceipt> {
    const input = parseReviewSubmission(args), identity = this.identities.get(context.identity.token)!;
    const source = this.messageSource(state, context);
    if (!context.threadId || !context.turnId || !context.callId) throw new WorkflowError('PERMISSION_DENIED', '提交核对需要原生会话、轮次和调用标识。');
    const assertIdentity = () => {
      if (this.closed || this.identities.get(identity.token) !== identity || this.states.get(identity.projectId) !== state || !identity.tools.includes('request_review')) throw new WorkflowError('PERMISSION_DENIED', 'MCP 身份无效或已撤销。');
      this.messageSource(state, context);
    };
    const replay = () => {
      assertIdentity();
      const receipt = findReviewReceipt(state, identity.nodeId, input, context);
      if (receipt) this.bindReplayCall(state, 'humanReviews', state.humanReviews.findIndex(review => review.id === receipt.review_id), context);
      return receipt;
    };
    const accepted = replay(); if (accepted) return accepted;
    const questionPoint = input.checkpoint_id === undefined ? { id: `question-${randomUUID()}`, name: input.title, ownerNodeId: identity.nodeId, requiredForNodeIds: [], dependsOn: [] as string[], revision: 1 } : undefined;
    const validate = () => {
      assertIdentity();
      const live = this.messageSource(state, context), node = state.nodes.find(node => node.id === identity.nodeId);
      if (!live || live !== source || live.status !== 'running' || live.turnId !== context.turnId || live.terminal || live.pauseRequested || live.stopRequested || state.stopRequested || !node || !['starting', 'running', 'resuming'].includes(node.status ?? '')) throw new WorkflowError('SOURCE_NOT_ACTIVE', '来源任务已结束或正在暂停或停止。');
      const point = questionPoint ?? state.reviewPolicy.checkpoints.find(point => point.id === input.checkpoint_id);
      if (!point || point.ownerNodeId !== identity.nodeId) throw new WorkflowError('PERMISSION_DENIED', '只能由生效核对点的责任节点提交。');
      return point;
    };
    const point = validate(), policyRevision = state.reviewPolicy.revision;
    const upstreamState = { ...state, reviewPolicy: { ...state.reviewPolicy, checkpoints: state.reviewPolicy.checkpoints.map(item => point.dependsOn.includes(item.id) ? { ...item, requiredForNodeIds: [...new Set([...item.requiredForNodeIds, identity.nodeId])] } : item) } };
    const upstreamDependencies = structuredClone(source!.reviewDependencies ?? []);
    for (const dependency of reviewDependencies(upstreamState, identity.nodeId)) if (!upstreamDependencies.some(item => item.checkpointId === dependency.checkpointId)) upstreamDependencies.push(dependency);
    const validateAncestry = () => {
      if (reviewGate(state, upstreamDependencies).state === 'stale') throw new WorkflowError('REVISION_CONFLICT', '来源任务的上游核对依据已过期，请基于当前版本重新执行后提交。');
    };
    validateAncestry();
    const itemMaterials = captureItemMaterials(state, input.item_ids ?? [], input.comment_ids ?? []);
    const materialAttachments = [...input.attachments!, ...itemMaterials.filter(item => item.kind === 'document').map(item => ({ path: state.management!.items.find(current => current.id === item.id)!.path! }))];
    let attachments;
    try { attachments = await prepareMessageAttachments(state.project.root, state, materialAttachments); }
    catch (error) { const accepted = replay(); if (accepted) return accepted; throw new McpError(ErrorCode.InvalidParams, `附件准备失败：${error instanceof Error ? error.message : String(error)}`); }
    const preparedReplay = replay(); if (preparedReplay) return preparedReplay;
    validate();
    if (policyRevision !== state.reviewPolicy.revision) throw new WorkflowError('REVISION_CONFLICT', '准备材料期间核对规则已变化，请重新提交。');
    validateAncestry();
    assertItemMaterials(state, itemMaterials);
    const sourceFiles = materialAttachments.flatMap((item, index) => item.path !== undefined ? [{ path: item.path, sha256: attachments[index].sha256, size: attachments[index].size }] : []);
    const selectedMaterials = itemMaterials.length ? { itemMaterials } : {};
    const kind = questionPoint ? { kind: 'question' as const } : {};
    const bundle = JSON.stringify({ checkpointId: point.id, checkpointRevision: point.revision, title: input.title, content: input.content, attachments, sourceFiles, upstreamDependencies, ...selectedMaterials, ...kind });
    const review: StoredHumanReview = { id: randomUUID(), projectId: state.project.id, checkpointId: point.id, checkpointRevision: point.revision,
      version: Math.max(0, ...state.humanReviews.filter(item => item.checkpointId === point.id).map(item => item.version)) + 1,
      requestId: input.request_id, request: input, nodeId: identity.nodeId, taskId: source!.id, threadId: context.threadId, turnId: context.turnId, callId: context.callId,
      title: input.title, content: structuredClone(input.content), attachments, sourceFiles, upstreamDependencies, bundle, bundleHash: hashReviewBundle(bundle), status: 'pending', createdAt: now(), decision: null, supersededBy: null, ...selectedMaterials, ...kind };
    await validateReviewOwnMaterials(state.project.root, state, review);
    const validatedReplay = replay(); if (validatedReplay) return validatedReplay;
    validate();
    if (policyRevision !== state.reviewPolicy.revision) throw new WorkflowError('REVISION_CONFLICT', '准备材料期间核对规则已变化，请重新提交。');
    validateAncestry();
    // Another submission may have committed while its materials were being checked.
    assertItemMaterials(state, itemMaterials);
    review.version = Math.max(0, ...state.humanReviews.filter(item => item.checkpointId === point.id).map(item => item.version)) + 1;
    try {
      this.commit(state, draft => {
        for (const previous of draft.humanReviews.filter(item => item.checkpointId === point.id && !item.supersededBy)) { previous.supersededBy = review.id; previous.status = 'superseded'; }
        draft.humanReviews.push(review); reconcileReviewTasks(draft);
        addConversation(draft, { id: `review:${review.id}`, nodeId: identity.nodeId, taskId: source!.id, threadId: context.threadId, turnId: context.turnId, itemId: null,
          direction: 'event', source: { kind: 'node', nodeId: identity.nodeId, name: source!.nodeSnapshot.name }, content: { type: 'reviewSubmitted', review: humanReviewView(review, draft.management) },
          text: questionPoint ? `向用户提问「${review.title}」，等待回答。` : `提交人工核对「${review.title}」版本 ${review.version}，等待用户决定。`, attachments: structuredClone(attachments), createdAt: review.createdAt, status: 'completed' });
      });
    } catch (error) { throw new WorkflowError('STORAGE_UNAVAILABLE', error instanceof Error ? error.message : String(error)); }
    return reviewReceipt(review);
  }
  private currentReview(state: ProjectState, input: { reviewId: string; version: number; bundleHash: string }): StoredHumanReview {
    const review = state.humanReviews.find(item => item.id === input.reviewId);
    if (!review || review.version !== input.version || review.bundleHash !== input.bundleHash || hashReviewBundle(review.bundle) !== review.bundleHash || review.status !== 'pending' || review.supersededBy
      || state.humanReviews.some(item => item.checkpointId === review.checkpointId && item.version > review.version)) throw new WorkflowError('REVISION_CONFLICT', '核对版本、材料或状态已经变化，请刷新后操作。');
    return review;
  }
  private async decideReview(state: ProjectState, command: Extract<AppCommand, { type: 'decide_review' }>, actionId?: string): Promise<void> {
    if (typeof actionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(actionId)) throw new Error('人工决定必须提供有效的持久命令编号。');
    if (!['approved', 'changes_requested'].includes(command.decision) || typeof command.comment !== 'string' || command.comment.includes('\0') || command.comment.length > 20000 || command.decision === 'changes_requested' && !command.comment.trim()) throw new Error('修改请求必须填写原始意见，意见不能超过 20000 个字符。');
    const replay = () => {
      const byCommand = state.humanReviews.find(review => review.decision?.commandId === actionId);
      const review = byCommand ?? state.humanReviews.find(review => review.id === command.reviewId && review.decision);
      if (!review) return false;
      const decision = review.decision!;
      if (decision.reviewId !== command.reviewId || decision.version !== command.version || decision.bundleHash !== command.bundleHash || decision.decision !== command.decision || decision.comment !== command.comment) throw new WorkflowError('REQUEST_CONFLICT', '决定命令编号或已保存决定内容冲突。');
      return true;
    };
    if (replay()) return;
    const review = this.currentReview(state, command);
    if (review.kind === 'question' && (command.decision !== 'approved' || !command.comment.trim())) throw new Error('请填写回答后再提交。');
    await validateReviewMaterials(state.project.root, state, review);
    if (replay()) return;
    this.commit(state, draft => {
      const current = this.currentReview(draft, command);
      assertItemMaterials(draft, current.itemMaterials ?? []);
      const point = draft.reviewPolicy.checkpoints.find(point => point.id === current.checkpointId);
      if (current.kind !== 'question' && (!point || point.revision !== current.checkpointRevision || point.ownerNodeId !== current.nodeId)) throw new WorkflowError('REVISION_CONFLICT', '核对规则或责任节点已经变化，请重新提交。');
      if (reviewGate(draft, current.upstreamDependencies).state !== 'ready') throw new WorkflowError('REVISION_CONFLICT', '上游核对版本尚未通过或已经变化，请重新提交。');
      const node = draft.nodes.find(node => node.id === current.nodeId), source = draft.tasks.find(task => task.id === current.taskId);
      if (!node || !source) throw new WorkflowError('TARGET_UNAVAILABLE', '核对来源节点或会话不存在。');
      const createdAt = now(), body = current.kind === 'question'
        ? `用户回答「${current.title}」（${current.id}）：\n${command.comment}`
        : `系统投递：用户${command.decision === 'approved' ? '通过' : '提出修改'}人工核对「${current.title}」版本 ${current.version}（${current.id}）。\n原始用户意见：\n${command.comment}`;
      const next = this.addTask(draft, node, body, { reviewId: current.id, version: current.version, decision: command.decision, comment: command.comment }, 'queued', 1, source.runId);
      next.mode = source.mode; next.threadId = current.threadId;
      next.nativeInput = [{ type: 'text', text: `${body}\n\n核对正文：\n${JSON.stringify(current.content, null, 2)}`, text_elements: [] }, ...messageAttachmentInput(state.project.root, current.attachments)];
      current.status = command.decision;
      current.decision = { commandId: actionId, reviewId: current.id, version: current.version, bundleHash: current.bundleHash, decision: command.decision, comment: command.comment, createdAt, continuationTaskId: next.id };
      addConversation(draft, { id: `input:${next.id}`, nodeId: node.id, taskId: next.id, threadId: current.threadId, turnId: null, itemId: null, direction: 'input', source: { kind: 'system' }, controlActionId: actionId,
        content: { type: 'reviewDecision', ...current.decision }, text: body, attachments: structuredClone(current.attachments), createdAt, status: next.status });
      this.activity(draft, node.id, next.id, 'review', body); reconcileReviewTasks(draft);
    });
    if (state.project.mode === 'demo' || this.account.status.authenticated) void this.pump(state.project.id);
  }
  private observeProjectDocuments(state: ProjectState) {
    const management = observeDocumentChanges(state); if (management) this.commit(state, draft => { draft.management = management; });
  }
  private alignLegacyDocumentNames(state: ProjectState) {
    const { management, project } = state;
    if (!management || !['idle', 'completed'].includes(project.status) || this.storageErrors.has(project.id)
      || state.tasks.some(task => !['completed', 'failed', 'cancelled'].includes(task.status))) return;
    const legacy = management.items.filter(item => usesLegacyDocumentName(item, management)).sort((a, b) => a.number - b.number);
    for (const item of legacy) {
      try {
        if (hasPendingDocumentChange(project.root)) return;
        this.updateProjectItem(state, { request_id: randomUUID(), operation: 'edit', id: item.id, expected_revision: item.revision,
          expected_hash: item.fileHash ?? null, nameFromTitle: true, title: item.title, reason: '同步旧版自动生成的文件名' }, { kind: 'user' }, { alignLegacyName: true });
      } catch (error) {
        console.warn(`旧版文档 ${item.number} 的文件名未同步`, error instanceof Error ? error.message : String(error));
      }
    }
  }
  private updateProjectItem(state: ProjectState, input: ItemMutation, actor: ItemActor,
    { assertActive, alignLegacyName }: { assertActive?: () => void; alignLegacyName?: boolean } = {}) {
    requireSettledDocumentChange(state.project.root, state, `${actor.kind}:${actor.nodeId ?? ''}:${input?.request_id}`);
    const result = applyItemMutation(state, input, actor, { alignLegacyName });
    if (!result.replay) {
      assertActive?.();
      const commit = () => this.commit(state, draft => { draft.management = result.management; }, !result.documentChange);
      if (result.documentChange) {
        commitDocument(state.project.root, state, result.management, result.receipt.itemId, result.documentChange, commit);
        this.emit();
      }
      else commit();
    }
    return { receipt: result.receipt, detail: readProjectItem(state, result.receipt.itemId) };
  }
  private messageSource(state: ProjectState, context: McpCallContext): StoredTask | undefined {
    if (!context.threadId && !context.turnId) return undefined;
    const source = state.tasks.find(task => task.nodeId === context.identity.nodeId && task.threadId === context.threadId && (task.turnId === context.turnId || task.previousTurnIds?.includes(context.turnId)));
    if (!source) throw new WorkflowError('PERMISSION_DENIED', 'MCP 会话身份与原生执行不匹配。');
    return source;
  }
  private async editWorkflow(state: ProjectState, args: Record<string, unknown>, context: McpCallContext): Promise<object> {
    const versioned = Object.hasOwn(args, 'operation');
    const input = versioned ? parseWorkflowEdit(args) : null;
    const identity = this.identities.get(context.identity.token)!;
    const source = this.messageSource(state, context);
    if (!context.threadId || !context.turnId || !context.callId) throw new WorkflowError('PERMISSION_DENIED', '写入需要原生会话、轮次和调用标识。');
    if (input) { const replay = this.workflowReplay(state, input, context); if (replay) return replay; }
    const assertIdentity = () => {
      if (this.closed || this.identities.get(identity.token) !== identity || this.states.get(identity.projectId) !== state || !identity.tools.includes('update_workflow')) throw new WorkflowError('PERMISSION_DENIED', 'MCP 身份无效或已撤销。');
    };
    const assertSource = () => {
      assertIdentity();
      const live = this.messageSource(state, context), node = state.nodes.find(node => node.id === identity.nodeId);
      if (!live || live !== source || live.status !== 'running' || live.turnId !== context.turnId || live.terminal || live.pauseRequested || live.stopRequested || state.stopRequested || !node || !['starting', 'running', 'resuming'].includes(node.status ?? '')) throw new WorkflowError('SOURCE_NOT_ACTIVE', '来源任务已结束、提交终结动作或正在暂停或停止。');
    };
    assertSource();
    if (!input) return this.saveNode(state, args.node, true);
    const replayAfterWait = () => { assertIdentity(); this.messageSource(state, context); return this.workflowReplay(state, input, context); };
    // Validate the current candidate before discovery, then rebuild it against live state after the await.
    if (input.operation === 'save_node') {
      const selected = this.applyNodeChange(structuredClone(state), input.node, identity, input.related_to, input.condition);
      if (selected.model || selected.skills?.length || selected.plugins?.length) {
        const runtime = await this.runtime(state, 'codex');
        const connectedReplay = replayAfterWait(); if (connectedReplay) return connectedReplay;
        assertSource();
        if (!this.currentRuntime(state.project.id, runtime)) throw new WorkflowError('SOURCE_NOT_ACTIVE', '能力目录所属连接已经结束。');
        const catalog = await loadCapabilityCatalog(runtime.client, state.project.root);
        const discoveredReplay = replayAfterWait(); if (discoveredReplay) return discoveredReplay;
        assertSource();
        if (!this.currentRuntime(state.project.id, runtime)) throw new WorkflowError('SOURCE_NOT_ACTIVE', '能力目录所属连接已经结束，请重试。');
        const unavailable = (method: string, label: string): never => {
          const errors = catalog.errors.filter(error => error.startsWith(`${method}:`));
          throw new McpError(ErrorCode.InvalidParams, errors.length ? `无法确认${label}能力目录：${errors.join('；')}` : `${label}不在项目的真实能力目录中，请重新选择。`);
        };
        if (selected.model && !catalog.models.some(model => model.id === selected.model)) unavailable('model/list', '模型');
        for (const skill of selected.skills ?? []) if (!catalog.skills.some(item => item.path === skill.path && item.name === skill.name)) unavailable('skills/list', '技能');
        for (const plugin of selected.plugins ?? []) if (!catalog.plugins.some(item => item.id === plugin.id && item.name === plugin.name)) unavailable('plugin/installed', '插件');
      }
    }
    assertSource();
    let receipt!: WorkflowEditReceipt;
    try {
      this.commit(state, draft => {
        if (input.operation === 'save_node') {
          const { threads, status, ...node } = this.applyNodeChange(draft, input.node, identity, input.related_to, input.condition);
          receipt = { accepted: true, request_id: input.request_id, operation: input.operation, node };
        } else if (input.operation === 'save_edge') receipt = { accepted: true, request_id: input.request_id, operation: input.operation, edge: this.applyEdgeChange(draft, input.edge) };
        else if (input.operation === 'save_group') receipt = { accepted: true, request_id: input.request_id, operation: input.operation, group: this.applyGroupChange(draft, input.group) };
        else {
          this.deleteGroup(draft, input.groupId, input.revision);
          receipt = { accepted: true, request_id: input.request_id, operation: input.operation, groupId: input.groupId, revision: input.revision };
        }
        draft.workflowReceipts.push({ receipt: structuredClone(receipt), nodeId: identity.nodeId, request: input, threadId: context.threadId, turnId: context.turnId, callId: context.callId });
      });
    } catch (error) {
      if ((!receipt && !this.storageErrors.has(state.project.id)) || error instanceof WorkflowError) throw error;
      throw new WorkflowError('STORAGE_UNAVAILABLE', error instanceof Error ? error.message : String(error));
    }
    if (input.operation === 'save_node') this.revoke(state.project.id, input.node.id);
    return structuredClone(receipt);
  }
  private async invokeComfyTool(name: ComfyTool, args: Record<string, unknown>, context: McpCallContext): Promise<unknown> {
    const identity = this.identities.get(context.identity.token)!, state = this.state(identity.projectId);
    const writing = !COMFY_READ_TOOLS.includes(name), source = this.messageSource(state, context);
    const assertAuthorized = () => {
      if (this.closed || this.identities.get(identity.token) !== identity || this.states.get(identity.projectId) !== state || state.project.template !== 'comfyui' || !identity.comfy || !identity.tools.includes(name)) throw new WorkflowError('PERMISSION_DENIED', 'Comfy 身份无效或权限已撤销。');
      this.messageSource(state, context);
      if (writing) {
        if (![context.threadId, context.turnId, context.callId].every(value => typeof value === 'string' && /^[\x21-\x7e]{1,1000}$/.test(value))) throw new WorkflowError('PERMISSION_DENIED', 'Comfy 写入需要有效原生 Thread、Turn 和 call 标识。');
        const node = state.nodes.find(node => node.id === identity.nodeId);
        if (!source || source.status !== 'running' || source.turnId !== context.turnId || source.terminal || source.pauseRequested || source.stopRequested || state.stopRequested || !node || !['starting', 'running', 'resuming'].includes(node.status ?? '')) throw new WorkflowError('SOURCE_NOT_ACTIVE', 'Comfy 来源任务已结束或正在暂停或停止。');
      }
    };
    assertAuthorized();
    if (!this.options.comfyHost) throw new Error('Comfy 宿主不可用。');
    const { request, capture } = await captureComfyRequest(name, args, state.project.root, state.project.id);
    assertAuthorized();
    const actor: ComfyActor = writing ? { kind: 'codex', nodeId: identity.nodeId, threadId: context.threadId, turnId: context.turnId, callId: context.callId } : { kind: 'user' };
    const result = await this.options.comfyHost.request(state.project.id, request, actor);
    assertAuthorized();
    return capture ? { ...result, capture } : result;
  }
  async invokeTool(name: WorkflowTool, args: Record<string, unknown>, context: McpCallContext): Promise<unknown> {
    if (this.closed) throw new Error('应用后台已经关闭。');
    const identity = this.identities.get(context.identity.token);
    const collaboration = ['send_message', 'get_delivery', 'read_history', 'request_review', 'get_review'].includes(name) || (name === 'update_workflow' && Object.hasOwn(args, 'operation'));
    if (!identity || identity.projectId !== context.identity.projectId || identity.nodeId !== context.identity.nodeId) { if (collaboration) throw new WorkflowError('PERMISSION_DENIED', 'MCP 身份无效或已撤销。'); throw new Error('MCP 身份无效或已撤销。'); }
    if (!identity.tools.includes(name) && !(name === 'send_message' && context.edge)) { if (collaboration) throw new WorkflowError('PERMISSION_DENIED', '当前节点没有调用这个工具的权限。'); throw new Error('当前节点没有调用这个工具的权限。'); }
    const state = this.state(identity.projectId);
    if ((COMFY_TOOLS as readonly string[]).includes(name)) return this.invokeComfyTool(name as ComfyTool, args, context);
    if ((MANAGEMENT_TOOLS as readonly string[]).includes(name)) {
      const source = this.messageSource(state, context);
      if (name === 'search_project_items') { this.observeProjectDocuments(state); return queryProjectItems(state, args); }
      if (name === 'get_project_item') {
        this.observeProjectDocuments(state);
        if (Object.keys(args).some(key => !['id', 'cursor', 'limit', 'comment_id'].includes(key)) || typeof args.id !== 'string') throw new Error('请提供工作项 id 和合法分页字段。');
        return readProjectItem(state, args.id, { cursor: args.cursor as string | undefined, limit: args.limit as number | undefined, commentId: args.comment_id as string | undefined });
      }
      if (!context.threadId || !context.turnId || !context.callId) throw new WorkflowError('PERMISSION_DENIED', '写入需要原生会话、轮次和调用标识。');
      return this.updateProjectItem(state, args as unknown as ItemMutation, { kind: 'node', nodeId: identity.nodeId, taskId: source?.id, threadId: context.threadId, turnId: context.turnId, callId: context.callId }, { assertActive: () => {
        if (!source || source.status !== 'running' || source.turnId !== context.turnId || source.terminal || source.pauseRequested || source.stopRequested || state.stopRequested) throw new WorkflowError('SOURCE_NOT_ACTIVE', '当前执行已结束或正在暂停，不能接受新的管理写入。');
      } });
    }
    if (name === 'request_review') return this.requestReview(state, args, context);
    if (name === 'get_review') {
      this.messageSource(state, context);
      if (Object.keys(args).length !== 1 || !['review_id', 'request_id'].some(key => typeof args[key] === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(args[key] as string))) throw new McpError(ErrorCode.InvalidParams, '请只提供 review_id 或本节点的 request_id。');
      const review = state.humanReviews.find(item => args.review_id ? item.id === args.review_id : item.nodeId === identity.nodeId && item.requestId === args.request_id);
      if (!review) throw new WorkflowError('TARGET_UNAVAILABLE', '找不到核对事项。');
      return humanReviewView(review, state.management);
    }
    if (name === 'send_message') return this.sendNodeMessage(state, args, context);
    if (name === 'get_delivery') { this.messageSource(state, context); return deliveryView(state, identity.nodeId, args); }
    if (name === 'read_history') { this.messageSource(state, context); return readConversationPage(state, args); }
    if (name === 'update_workflow') return this.editWorkflow(state, args, context);
    if (name === 'get_project_context') {
      this.messageSource(state, context);
      this.observeProjectDocuments(state);
      if (Object.keys(args).some(key => key !== 'include_capabilities') || (args.include_capabilities !== undefined && typeof args.include_capabilities !== 'boolean')) throw new McpError(ErrorCode.InvalidParams, 'include_capabilities 必须是布尔值。');
      let capabilities;
      if (args.include_capabilities) {
        const runtime = await this.runtime(state, 'codex');
        if (!this.currentRuntime(state.project.id, runtime)) throw new Error('能力目录所属连接已经结束。');
        capabilities = await loadCapabilityCatalog(runtime.client, state.project.root);
        if (!this.currentRuntime(state.project.id, runtime)) throw new Error('能力目录所属连接已经结束，请重试。');
        if (this.identities.get(identity.token) !== identity || !identity.tools.includes(name) || this.states.get(identity.projectId) !== state) throw new Error('MCP 身份无效或已撤销。');
        this.messageSource(state, context);
      }
      const comfy = state.project.template === 'comfyui' ? await this.options.comfyHost?.request(state.project.id, { type: 'summary' }, { kind: 'user' }) ?? { runtime: { status: 'unavailable' }, error: 'Comfy 宿主不可用。' } : undefined;
      if (this.identities.get(identity.token) !== identity || this.states.get(identity.projectId) !== state) throw new Error('MCP 身份无效或已撤销。');
      this.messageSource(state, context);
      const task = state.tasks.find(task => task.nodeId === identity.nodeId && task.status === 'running' && task.threadId === context.threadId && task.turnId === context.turnId) ?? null;
      const currentItems = task?.workContext?.observed.map(reference => {
        const item = state.management?.items.find(item => item.id === reference.id);
        return item ? { id: item.id, kind: item.kind, title: item.title, revision: item.revision, status: item.status, archived: item.archived, deletedAt: item.deletedAt } : { id: reference.id, missing: true };
      }) ?? [];
      return { ...projectContext(state, identity.nodeId, task, task ? taskAttachments(state.project.root, task) : []), work_context: task?.workContext ?? null, current_work_items: currentItems,
        management_tools: identity.tools.filter(tool => (MANAGEMENT_TOOLS as readonly string[]).includes(tool)), ...(capabilities ? { capabilities } : {}), ...(comfy ? { comfy } : {}) };
    }
    if (!context.threadId || !context.turnId || !context.callId) throw new Error('写入需要原生会话、轮次和调用标识。');
    const task = state.tasks.find(t => t.nodeId === identity.nodeId && t.status === 'running' && t.threadId === context.threadId && t.turnId === context.turnId)
      ?? (name === 'handoff' || name === 'complete_task' ? state.tasks.find(t => t.nodeId === identity.nodeId && t.threadId === context.threadId && t.terminal && (t.terminal.turnId ?? t.turnId) === context.turnId) : undefined);
    if (!task) throw new Error('MCP 会话身份与当前活动执行不匹配。');
    const fingerprint = JSON.stringify([name, args]);
    if ((name === 'handoff' || name === 'complete_task') && task.terminal) {
      if (task.terminal.fingerprint !== fingerprint) throw new Error('本次执行已提交其他终结动作，不能重复交接不同成果。');
      return { accepted: true, handoffId: task.terminal.handoffId ?? null, status: 'waiting_source', taskId: task.id };
    }
    if (state.stopRequested || task.stopRequested || task.pauseRequested) throw new Error('本轮正在暂停或停止，不再接受新的交接或结果提交。');
    const result = args.result;
    if (result === undefined) throw new Error('请提供交接内容。');
    if (name === 'handoff') {
      const targetId = text(args.to_node_id, '目标节点', 100); const target = state.nodes.find(n => n.id === targetId);
      if (!target || target.id === task.nodeId) throw new Error('请选择项目中其他可接收任务的节点。');
      const instruction = text(args.task, '交接任务'), reason = text(args.reason, '交接理由', 4000);
      this.stores.get(identity.projectId)!.artifact(task.id, result);
      this.commit(state, draft => {
        const source = draft.tasks.find(item => item.id === task.id)!;
        const next = this.addTask(draft, draft.nodes.find(node => node.id === targetId)!, instruction, result, 'waiting_source', 1, source.runId);
        if (source.nativeInput) next.nativeInput = [{ type: 'text', text: `${instruction}\n\n来自「${source.nodeSnapshot.name}」的内容：\n${typeof result === 'string' ? result : JSON.stringify(result, null, 2)}`, text_elements: [] }];
        const handoff = { id: next.id, sourceTaskId: source.id, fromNodeId: source.nodeId, toNodeId: target.id, task: instruction, reason, result: structuredClone(result), status: 'waiting_source', createdAt: now() };
        draft.handoffs.push(handoff); source.result = structuredClone(result); source.terminal = { kind: 'handoff', result: structuredClone(result), fingerprint, handoffId: handoff.id, turnId: context.turnId, callId: context.callId };
        recordInput(draft, next);
        this.activity(draft, source.nodeId, source.id, 'handoff', `交接至「${target.name}」：${reason}（等待来源轮次结束）`);
      });
    } else if (name === 'complete_task') {
      if (args.blocked !== undefined && typeof args.blocked !== 'boolean') throw new Error('blocked 必须是布尔值。');
      this.stores.get(identity.projectId)!.artifact(task.id, result);
      this.commit(state, draft => {
        const source = draft.tasks.find(item => item.id === task.id)!;
        source.result = structuredClone(result); source.terminal = { kind: args.blocked ? 'blocked' : 'complete', result: structuredClone(result), fingerprint, reason: typeof args.reason === 'string' ? args.reason : undefined, turnId: context.turnId, callId: context.callId };
      });
    } else throw new Error('不支持的工作流工具。');
    return { accepted: true, handoffId: task.terminal!.handoffId ?? null, status: 'waiting_source', taskId: task.id };
  }
  private onNativeEvent(projectId: string, event: NativeEvent) {
    if (this.closed) return;
    const state = this.states.get(projectId); if (!state) return;
    const p = event.params ?? {};
    if (event.method === 'serverRequest/resolved') {
      for (const [key, request] of this.requests) if (request.projectId === projectId && request.id === p.requestId) this.requests.delete(key);
      this.emit(); return;
    }
    const threadId = p.threadId;
    const turnId = p.turnId ?? p.turn?.id;
    const node = state.nodes.find(node => Object.values(node.threads).includes(threadId));
    const task = state.tasks.find(task => !task.steering && task.threadId === threadId && (turnId ? task.turnId === turnId : task.status === 'running'))
      ?? state.tasks.find(task => task.threadId === threadId && turnId && task.previousTurnIds?.includes(turnId))
      ?? state.tasks.find(task => task.status === 'running' && task.threadId === threadId && !task.turnId);
    if (event.method === 'hook/started' || event.method === 'hook/completed') {
      const hookNode = node ?? state.archivedNodes?.find(node => Object.values(node.threads).includes(threadId));
      if (!hookNode) {
        const runtime = this.runtimes.get(projectId);
        if (runtime && typeof threadId === 'string' && p.run?.id) (runtime.unboundHooks ??= []).push(structuredClone(event));
        return;
      }
      if (!p.run || typeof p.run.id !== 'string') return;
      const completed = event.method === 'hook/completed';
      const description = `${p.run.eventName ?? 'hook'} · ${p.run.status ?? (completed ? 'completed' : 'running')}`;
      nativeItem(state, hookNode.id, threadId, turnId ?? '', { id: `hook:${p.run.id}`, type: 'hookExecution', text: description, run: structuredClone(p.run) }, task, completed, now());
      const kind = `hook:${p.run.id}`, activity = state.activities.find(item => item.kind === kind && item.nodeId === hookNode.id);
      if (activity) activity.text = description; else this.activity(state, hookNode.id, task?.id ?? null, kind, description);
      this.persist(state); return;
    }
    if (!node) return;
    if (event.method === 'turn/started') {
      if (!task || task.status !== 'running' || task.previousTurnIds?.includes(p.turn.id)) return;
      if (!task.turnId) { task.turnId = p.turn.id; this.persist(state); }
      if (state.stopRequested || task.stopRequested) {
        const runtime = this.runtimes.get(projectId);
        if (runtime) this.detached(projectId, runtime.client.rpc('turn/interrupt', { threadId: task.threadId, turnId: task.turnId }).catch(error => { if (this.currentRuntime(projectId, runtime)) this.onDisconnect(projectId, String(error)); }));
      }
      else if (node.status === 'pausing') this.interruptTask(state, task);
      else if (node.status !== 'resuming') { node.status = 'running'; this.persist(state); }
      return;
    }
    if (task && p.turnId && task.turnId && p.turnId !== task.turnId) return;
    if (event.method === 'item/mcpToolCall/progress' && p.itemId) {
      const entry = state.conversation.find(entry => entry.threadId === threadId && entry.turnId === turnId && entry.itemId === p.itemId);
      if (entry && !entry.completedAt) { entry.content = { ...(entry.content as object), progress: p.message }; entry.text = `${contentText(entry.content)}\n${String(p.message ?? '')}`; this.persist(state); }
      return;
    }
    if ((event.method === 'item/started' || event.method === 'item/completed') && p.item?.id) {
      const completed = event.method === 'item/completed';
      if (!completed && state.conversation.some(entry => entry.threadId === threadId && entry.turnId === turnId && entry.itemId === p.item.id && (entry.completedAt || entry.status === 'completed'))) return;
      const entry = nativeItem(state, node.id, threadId, turnId ?? task?.turnId ?? '', p.item, task, completed, typeof p.startedAtMs === 'number' ? new Date(p.startedAtMs).toISOString() : now());
      if (completed && typeof p.completedAtMs === 'number') entry.completedAt = new Date(p.completedAtMs).toISOString();
      if (p.item.type !== 'agentMessage' && p.item.type !== 'userMessage') {
        const kind = `item:${p.item.id}`; const activity = state.activities.find(activity => activity.taskId === task?.id && activity.kind === kind);
        const description = `${completed ? '已完成' : '正在执行'}：${contentText(p.item)}`;
        if (activity) activity.text = description; else this.activity(state, node.id, task?.id ?? null, kind, description);
      }
      this.persist(state);
      if (entry.status === 'steered') void this.pump(projectId);
      if (p.item.type !== 'agentMessage') return;
    }
    if (['item/agentMessage/delta', 'item/plan/delta', 'item/reasoning/summaryTextDelta', 'item/reasoning/summaryPartAdded', 'item/reasoning/textDelta', 'item/commandExecution/outputDelta', 'item/fileChange/outputDelta'].includes(event.method) && p.itemId) {
      const previous = state.conversation.find(entry => entry.threadId === threadId && entry.turnId === (turnId ?? task?.turnId ?? '') && entry.itemId === p.itemId);
      if (previous?.completedAt || previous?.status === 'completed') return;
      const type = event.method.split('/')[1];
      const item: any = previous?.content && typeof previous.content === 'object' ? structuredClone(previous.content) : { id: p.itemId, type };
      const field = event.method.includes('outputDelta') ? 'aggregatedOutput' : 'text';
      if (type === 'reasoning') {
        const summary = event.method !== 'item/reasoning/textDelta', index = summary ? p.summaryIndex : p.contentIndex;
        if (!Number.isInteger(index) || index < 0) return;
        const key = summary ? 'summary' : 'content';
        item[key] = Array.isArray(item[key]) ? item[key] : [];
        item[key][index] = String(item[key][index] ?? '') + String(p.delta ?? '');
      } else item[field] = String(item[field] ?? '') + String(p.delta ?? '');
      nativeItem(state, node.id, threadId, turnId ?? task?.turnId ?? '', item, task, false, previous?.createdAt ?? now());
      this.stream(state);
    }
    if (event.method === 'turn/plan/updated') {
      if (typeof turnId !== 'string' || !turnId || task && task.status !== 'running') return;
      recordNativePlanUpdate(state, node.id, threadId, turnId,
        { id: `plan:${turnId}`, type: 'plan', plan: p.plan, explanation: p.explanation }, task, now());
      this.persist(state); return;
    }
    if (!task) return;
    if (event.method === 'item/agentMessage/delta') {
      const kind = `message:${p.itemId}`; const activity = state.activities.find(a => a.taskId === task.id && a.kind === kind);
      if (activity) activity.text += String(p.delta ?? ''); else this.activity(state, task.nodeId, task.id, kind, String(p.delta ?? ''));
      return;
    }
    if (event.method === 'item/completed' && p.item?.type === 'agentMessage') {
      const kind = `message:${p.item.id}`; const activity = state.activities.find(a => a.taskId === task.id && a.kind === kind);
      if (activity) activity.text = String(p.item.text ?? ''); else this.activity(state, task.nodeId, task.id, kind, String(p.item.text ?? ''));
      this.persist(state); return;
    }
    if (event.method === 'turn/completed') {
      if (p.turn?.id !== task.turnId || task.status !== 'running') return;
      this.runtimes.get(projectId)?.freshThreads?.delete(threadId);
      this.commit(state, draft => {
        this.finishTurn(draft, draft.nodes.find(item => item.id === node.id)!, draft.tasks.find(item => item.id === task.id)!, p, threadId);
        const management = observeDocumentChanges(draft); if (management) draft.management = management;
      });
      for (const [key, request] of this.requests) if (request.projectId === projectId && request.params?.threadId === threadId && (!request.params.turnId || request.params.turnId === task.turnId)) this.requests.delete(key);
      void this.pump(projectId);
    }
  }
  private finishTurn(state: ProjectState, node: StoredNode, task: StoredTask, p: any, threadId: string) {
    task.finishedAt = now();
    for (const item of p.turn.items ?? []) if (item?.id) nativeItem(state, node.id, threadId, task.turnId!, item, task, true, now());
    const paused = p.turn.status === 'interrupted' && task.pauseRequested && !task.stopRequested && !state.stopRequested;
    if (paused) {
      task.status = 'paused'; task.finishedAt = null; task.error = null;
      if (node.status !== 'resuming') node.status = 'paused';
      this.activity(state, node.id, task.id, 'control', node.status === 'resuming' ? '原生轮次已中断，准备在原会话继续。' : '节点已暂停，原生会话和未完成任务已保留。');
    } else if (p.turn.status === 'interrupted' && (task.stopRequested || state.stopRequested) && !task.terminal) {
      task.status = 'cancelled'; task.error = '用户停止本轮，原生轮次已确认中断。'; node.status = 'idle';
      this.activity(state, task.nodeId, task.id, 'control', task.error);
    } else if (p.turn.status !== 'completed' || p.turn.error) {
      task.status = task.terminal ? 'needs_reconciliation' : 'failed'; task.error = p.turn.error?.message ?? `原生轮次${p.turn.status === 'interrupted' ? '已中断' : '失败'}，请核对成果。`;
      node.status = 'blocked';
      for (const h of state.handoffs.filter(h => h.sourceTaskId === task.id)) h.status = 'needs_reconciliation';
      this.activity(state, task.nodeId, task.id, 'error', String(task.error));
    } else {
      task.status = 'completed';
      node.status = node.status === 'pausing' && !state.stopRequested && !task.stopRequested ? 'paused' : 'idle';
      if (task.terminal?.kind === 'handoff') {
        const handoff = state.handoffs.find(h => h.id === task.terminal!.handoffId)!;
        const next = state.tasks.find(t => t.id === handoff.id)!;
        if (next.status !== 'cancelled') { next.status = this.taskReviewGate(state, next).state === 'ready' ? 'queued' : 'waiting_review'; handoff.status = 'queued'; }
        this.activity(state, task.nodeId, task.id, 'completed', next.status === 'cancelled' ? '来源工作结束，接收任务已按停止请求取消。' : '来源成果已确认，交接任务进入接收队列。');
      } else {
        if (!task.terminal) task.result = state.conversation.findLast(entry => entry.taskId === task.id && (entry.content as any)?.type === 'agentMessage')?.text ?? null;
        this.activity(state, task.nodeId, task.id, 'completed', task.terminal?.kind === 'blocked' ? task.terminal.reason ?? '需要人工处理。' : '本次会话执行完成。');
      }
    }
    task.pauseRequested = false;
    const inputEntry = state.conversation.find(entry => entry.id === (task.resumeCount ? `continuation:${task.id}:${task.resumeCount}` : `input:${task.id}`));
    if (inputEntry) { inputEntry.status = task.status; inputEntry.completedAt = task.finishedAt ?? (paused ? now() : null); }
    this.updateStatus(state);
    if (state.stopRequested && !state.tasks.some(t => ['running', 'queued', 'waiting_source', 'needs_reconciliation'].includes(t.status))) state.project.status = 'idle';
  }
  private async configureTemplate(state: ProjectState, overwritten: import('../shared/template-setup.js').TemplateCapabilityId[] = []): Promise<AppReply> {
    const template = BUILTIN_TEMPLATES.find(template => template.id === state.project.template);
    if (!template) throw new Error('当前项目不是可配置的内置工作流模板。');
    const idle = () => {
      if (state.tasks.some(task => ['running', 'paused', 'queued', 'waiting_source', 'waiting_review', 'needs_reconciliation'].includes(task.status))) throw new Error('节点仍有活动或待处理任务，请处理完后配置模板。');
    };
    idle();
    const revisions = state.nodes.map(node => [node.id, node.revision]);
    const runtime = await this.runtime(state, 'codex');
    const catalog = await loadCapabilityCatalog(runtime.client, state.project.root);
    const selected = selectWorkflowCapabilities(state.nodes, catalog, state.project.root, overwritten);
    const observed = await loadRuntimeCapabilities(runtime.client, state.project.root);
    catalog.hooks = observed.hooks; catalog.mcpServers = observed.mcpServers; catalog.errors.push(...observed.errors);
    if (!this.currentRuntime(state.project.id, runtime)) throw new Error('能力目录所属连接已经结束，请重试。');
    idle();
    if (JSON.stringify(revisions) !== JSON.stringify(state.nodes.map(node => [node.id, node.revision]))) throw new WorkflowError('REVISION_CONFLICT', '节点配置已变化，请重新配置推荐能力。');
    const changed: string[] = [];
    this.commit(state, draft => {
      for (const node of selected.nodes) {
        const previous = draft.nodes.find(item => item.id === node.id)!;
        if (JSON.stringify([previous.skills ?? [], previous.plugins ?? []]) === JSON.stringify([node.skills ?? [], node.plugins ?? []])) continue;
        this.applyNodeChange(draft, node, null); changed.push(node.id);
      }
      this.activity(draft, null, null, 'definition', `${template.name}模板推荐能力已按实际目录配置。${selected.missing.length ? `仍有 ${selected.missing.length} 项未发现。` : ''}`);
    });
    for (const id of changed) this.revoke(state.project.id, id);
    catalog.errors.push(...selected.missing.map(item => `未发现推荐能力：${item}`));
    return { snapshot: this.snapshot(), catalog };
  }

  private async prepareTemplateCapabilities(state: ProjectState, template: BuiltinTemplateId, command: Extract<AppCommand, { type: 'template_setup' }>): Promise<AppReply> {
    const definition = JSON.stringify(state.nodes.map(node => [node.id, node.revision]));
    const idle = () => {
      if (state.tasks.some(task => !['completed', 'failed', 'cancelled'].includes(task.status))
        || [...this.admissions.keys(), ...this.pumping].some(key => key.startsWith(`${state.project.id}:`))
        || [...this.requests.values()].some(request => request.projectId === state.project.id)) throw new Error('项目仍有运行或待处理工作，请处理后再准备模板能力。');
    };
    idle();
    const runtime = await this.runtime(state, 'codex');
    const current = () => {
      if (this.closed || !this.currentRuntime(state.project.id, runtime)) throw Object.assign(new Error('原生连接已结束，请重新检查实际安装状态。'), { outcome: 'unknown' });
      idle();
      if (definition !== JSON.stringify(state.nodes.map(node => [node.id, node.revision]))) throw new Error('节点配置已变化，请重新检查模板能力。');
    };
    const read = async () => { const catalog = await loadCapabilityCatalog(runtime.client, state.project.root, true); current(); return catalog; };
    let catalog = await read();
    const inspect = (observed: typeof catalog) => inspectTemplateSetup(state.project.id, template, state.project.root, state.nodes, observed, state.templateSetup, command.retryUnfinished === true);
    const report = inspect(catalog);
    if (command.phase === 'inspect' || !setupDecisionReady(report, command.decision)) return { snapshot: this.snapshot(), templateSetup: report };
    const progress = () => this.commit(state, draft => { draft.templateSetup = { status: 'pending', items: structuredClone(report.items) }; });
    for (const item of report.items) {
      current();
      if (templateCapabilitySettled(item)) continue;
      if (command.decision?.choices[item.id] === 'skip') { if (item.state !== 'needs_auth') item.state = 'skipped'; item.message = item.state === 'needs_auth' ? '已跳过重新安装，仍需通过官方流程完成账号授权。' : '已按你的选择跳过，不覆盖已有能力。'; progress(); continue; }
      catalog = await read();
      const latest = inspect(catalog);
      const observed = latest.items.find(candidate => candidate.id === item.id)!;
      if (latest.blocked || JSON.stringify(observed.existing) !== JSON.stringify(item.existing)) {
        latest.needsChoices = true; latest.message ??= '准备期间已有能力发生变化，请重新选择覆盖或跳过。';
        return { snapshot: this.snapshot(), templateSetup: latest };
      }
      const authorizationPending = item.state === 'needs_auth';
      if (!authorizationPending) item.state = 'installing';
      item.message = `正在通过官方流程安装 ${item.name}…`; progress();
      let changedReport: import('../shared/template-setup.js').TemplateSetupReport | undefined;
      try {
        const result = await installTemplateCapability(runtime.client, state.project.root, item.id, command.decision?.choices[item.id] === 'overwrite', this.options.installTemplateSkill ?? installTemplateSkill, current, async () => {
          const latest = inspect(await read());
          if (latest.blocked || JSON.stringify(latest.items.find(candidate => candidate.id === item.id)!.existing) !== JSON.stringify(item.existing)) {
            changedReport = latest; latest.needsChoices = true; latest.message ??= '安装前已有能力发生变化，请重新选择覆盖或跳过。';
            throw new Error(latest.message);
          }
        });
        catalog = await read();
        const actual = inspectTemplateSetup(state.project.id, template, state.project.root, state.nodes, catalog).items.find(candidate => candidate.id === item.id)!;
        item.existing = actual.existing;
        if (result.needsAuth) { item.state = 'needs_auth'; item.message = '已安装，需要按官方流程完成相关账号授权。'; }
        else if (capabilityReady(item, catalog)) { item.state = 'installed'; item.message = '已安装，并已从实际能力目录确认。'; }
        else { item.state = 'failed'; item.message = '安装流程已返回，所需能力尚未全部发现，请重新检查此项。'; }
      } catch (error) {
        if (changedReport) return { snapshot: this.snapshot(), templateSetup: changedReport };
        item.state = authorizationPending ? 'needs_auth' : (error as any)?.outcome === 'unknown' ? 'unknown' : 'failed';
        item.message = `${authorizationPending ? '重新安装未确认，仍需通过官方流程完成授权。' : ''}${error instanceof Error ? error.message : String(error)}`;
      }
      progress();
    }
    current();
    const overwritten = report.items.filter(item => item.state === 'installed' && command.decision?.choices[item.id] === 'overwrite').map(item => item.id);
    const configured = await this.configureTemplate(state, overwritten);
    catalog = configured.catalog!;
    const actual = inspectTemplateSetup(state.project.id, template, state.project.root, state.nodes, catalog);
    actual.items = actual.items.map(item => ({ ...item, state: report.items.find(result => result.id === item.id)!.state, message: report.items.find(result => result.id === item.id)!.message }));
    let allAvailable = true;
    for (const item of actual.items) {
      const available = capabilityReady(item, catalog);
      allAvailable &&= available;
      if (item.state === 'skipped') {
        item.message = available ? '已跳过安装，当前可用。' : '已跳过安装，当前项目未启用此项。';
      } else if (item.state === 'installed' && !available && !actual.blocked) {
        item.state = 'failed';
        item.message = '当前项目尚未发现所需能力，请重新检查此项。';
      }
    }
    actual.status = !actual.blocked && actual.items.every(templateCapabilitySettled) ? (allAvailable ? 'ready' : 'complete') : 'partial';
    actual.needsChoices = false;
    this.commit(state, draft => { draft.templateSetup = { status: actual.status, items: actual.items, ...(actual.blocked ? { blocked: true } : {}) }; });
    return { ...configured, snapshot: this.snapshot(), templateSetup: actual };
  }

  private onDisconnect(projectId: string, error: string) {
    if (this.closed) return;
    const runtime = this.runtimes.get(projectId); if (runtime) { runtime.freshThreads?.clear(); runtime.status.connected = false; runtime.status.error = error; }
    const state = this.states.get(projectId); if (!state) return;
    for (const [key, request] of this.requests) if (request.projectId === projectId) this.requests.delete(key);
    const active = state.tasks.filter(t => t.status === 'running');
    const guiding = state.tasks.filter(task => task.steering === 'sending');
    for (const task of guiding) { task.steering = 'unknown'; task.error = '原生连接中断，引导结果尚未确认。'; recordInput(state, task).status = 'needs_reconciliation'; }
    for (const task of active) { task.status = 'needs_reconciliation'; task.error = error; state.project.status = 'blocked'; for (const h of state.handoffs.filter(h => h.sourceTaskId === task.id)) h.status = 'needs_reconciliation'; this.activity(state, task.nodeId, task.id, 'error', error); }
    if (active.length || guiding.length) this.persist(state); else this.emit();
  }
  close(retryFailed = false): Promise<void> {
    if (retryFailed && this.closeFailed) { this.closePromise = undefined; this.closeFailed = false; }
    if (this.closePromise) return this.closePromise;
    this.closed = true; clearTimeout(this.notifyTimer); this.feed.quiesce();
    this.closePromise = (async () => {
      const failures: unknown[] = [];
      await Promise.allSettled([...this.projectCreations.values(), ...this.templateSetups.values()]);
      for (const state of this.states.values()) {
        this.clearStream(state.project.id);
        if (this.storageErrors.has(state.project.id) || this.closeSaved.has(state.project.id) || !this.stores.has(state.project.id)) continue;
        try {
          for (const task of state.tasks.filter(t => t.status === 'running')) { task.status = 'needs_reconciliation'; task.error = '应用退出前执行尚未确认，下次启动请先核对。'; state.project.status = 'blocked'; }
          this.updateStatus(state); this.stores.get(state.project.id)!.save(state);
          this.closeSaved.add(state.project.id);
        } catch (error) { failures.push(error); }
      }
      if (failures.length) throw new AggregateError(failures, '后台关闭前保存失败：' + failures.map(String).join('；'));
      const clients = await Promise.allSettled([...this.ownedRuntimes].map(runtime => this.closeRuntime(runtime, retryFailed)));
      for (const result of clients) if (result.status === 'rejected') failures.push(result.reason);
      try { await this.feed.close(retryFailed); } catch (error) { failures.push(error); }
      try { await this.account.close(retryFailed); } catch (error) { failures.push(error); }
      try { if (!this.gatewayClosed) { await this.gateway?.close(); this.gatewayClosed = true; } } catch (error) { failures.push(error); }
      if (failures.length) throw new AggregateError(failures, '后台关闭未全部成功：' + failures.map(String).join('；'));
      for (const [id, store] of this.stores) { try { store.close(); this.stores.delete(id); } catch (error) { failures.push(error); } }
      try { this.notes?.close(); this.notes = undefined; } catch (error) { failures.push(error); }
      this.identities.clear(); this.requests.clear(); this.listeners.clear();
      if (failures.length) throw new AggregateError(failures, '后台关闭未全部成功：' + failures.map(String).join('；'));
    })().catch(error => { this.closeFailed = true; throw error; });
    return this.closePromise;
  }
}
