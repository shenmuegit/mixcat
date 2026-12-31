import type { PanelCommand, PanelSnapshot } from './panels.js';
import { MANAGEMENT_TOOLS, type IssueOwnerId, type IssueType, type ItemStatus } from './project-items.js';
import type { ComfyTool } from './comfy.js';
import type { PlanStepReceipt } from './native-records.js';
export const SESSION_TOOLS = ['get_project_context', 'read_history', 'request_review', 'get_review', ...MANAGEMENT_TOOLS] as const;
export type SessionTool = typeof SESSION_TOOLS[number] | ComfyTool;
export type ProjectTemplate = 'comfyui';
export type NativeAgentId = 'codex' | 'antigravity';
export type RunMode = NativeAgentId;
export function agentDisplayName(agent?: string | null): string {
  return agent === 'antigravity' ? 'Antigravity' : 'Codex';
}
export function supportsAgentCodexPlugins(agentRuntime: AgentRuntimeState | null | undefined, agent?: NativeAgentId): boolean {
  const active = agent ?? agentRuntime?.active ?? 'codex';
  return agentRuntime?.providers.find(provider => provider.id === active)?.capabilities.supportsCodexPlugins ?? active === 'codex';
}
export interface AgentCapabilities {
  supportsSteer: boolean;
  supportsCodexPlugins: boolean;
  supportsOauthBrowserLogin: boolean;
  requiresMcpTurnMetadata: boolean;
}
export interface AgentProviderStatus {
  id: NativeAgentId;
  name: string;
  protocol: 'codex-app-server' | 'acp-v1';
  available: boolean;
  executable: string | null;
  configuredExecutable: string | null;
  authenticated: boolean;
  statusText: string;
  capabilities: AgentCapabilities;
}
export interface AgentRuntimeState {
  active: NativeAgentId;
  providers: AgentProviderStatus[];
}
export type ProjectStatus = 'idle' | 'running' | 'pausing' | 'paused' | 'blocked' | 'completed';
export type SessionKind = 'chat' | 'issue' | 'comfy';
export type SessionStatus = 'idle' | 'starting' | 'running' | 'pausing' | 'resuming' | 'paused' | 'queued' | 'blocked' | 'completed';
export type TaskStatus = 'queued' | 'running' | 'paused' | 'waiting_review' | 'completed' | 'failed' | 'cancelled' | 'needs_reconciliation';
export type JsonObject = Record<string, unknown>;
export interface SkillSelection { name: string; path: string; }
export interface PluginSelection { id: string; name: string; }
export interface ReasoningEffortOption { reasoningEffort: string; description: string; }
export interface ModelCapability {
  id: string; name: string; isDefault?: boolean;
  supportedReasoningEfforts?: ReasoningEffortOption[]; defaultReasoningEffort?: string | null;
}
export interface CapabilityCatalog {
  models: ModelCapability[];
  skills: (SkillSelection & { description?: string })[];
  plugins: (PluginSelection & { description?: string; installed?: boolean; enabled?: boolean; version?: string; fingerprint?: string })[];
  errors: string[];
  hooks?: { eventName: string; enabled: boolean; trustStatus: string; sourcePath: string; key: string; currentHash: string | null; command?: string; matcher?: string | null }[];
  mcpServers?: { name: string; toolCount: number; status: string }[];
}
export interface HostAttachment { artifact_id: string; name: string; path: string; }
export type NativeInput = { type: string; mixcatAttachment?: HostAttachment; [key: string]: unknown };
export type MessageAttachmentInput = { path: string; artifact_id?: never } | { artifact_id: string; path?: never };
export interface AttachmentSnapshot { artifact_id: string; name: string; relativePath: string; sha256: string; size: number; }
export interface RequestReviewInput {
  request_id: string; kind?: 'review' | 'question'; review_key?: string | null; title: string; content: unknown;
  attachments?: MessageAttachmentInput[]; item_ids?: string[]; comment_ids?: string[];
}
export interface ReviewReceipt { accepted: true; review_id: string; kind: 'review' | 'question'; review_key: string | null; version: number; accepted_at: string; }
export type HumanReviewStatus = 'pending' | 'approved' | 'changes_requested' | 'withdrawn' | 'superseded';
export interface ReviewDecision {
  commandId: string; reviewId: string; version: number; bundleHash: string; decision: 'approved' | 'changes_requested'; comment: string; createdAt: string; continuationTaskId: string;
}
export interface ReviewSourceFile { path: string; sha256: string; size: number; }
export interface HumanReviewView {
  kind?: 'review' | 'question';
  reviewKey?: string | null;
  itemMaterials?: import('./project-items.js').ItemMaterial[]; materialsCurrent?: boolean;
  id: string; projectId: string; version: number; requestId: string;
  sessionId: string; taskId: string; nativeThreadId: string | null; turnId: string; callId: string;
  title: string; content: unknown; attachments: AttachmentSnapshot[]; sourceFiles: ReviewSourceFile[];
  bundleHash: string; status: HumanReviewStatus; createdAt: string; decision: ReviewDecision | null; supersededBy: string | null;
}
export type SessionErrorCode = 'REQUEST_CONFLICT' | 'TARGET_UNAVAILABLE' | 'REVISION_CONFLICT' | 'SOURCE_NOT_ACTIVE' | 'PERMISSION_DENIED' | 'STORAGE_UNAVAILABLE';
export interface ConversationEntry {
  id: string; seq: number; sessionId: string; taskId: string | null; nativeThreadId: string | null; turnId: string | null; itemId: string | null;
  direction: 'input' | 'output' | 'event'; source: { kind: 'user' | 'session' | 'system' | 'unknown'; sessionId?: string; name?: string } | null;
  nativeRole?: 'user' | 'assistant' | 'tool'; rawItem?: unknown; controlActionId?: string;
  fromHistory?: true;
  planStepReceipts?: PlanStepReceipt[];
  /** For thread-scoped hooks, null identifies the initial execution. Older records omit this field. */
  resumeActionId?: string | null;
  attachments?: AttachmentSnapshot[];
  text: string; content: unknown; createdAt: string; completedAt?: string | null; status?: string;
}
export interface HistoryQuery { session_id?: string; task_id?: string; limit?: number; cursor?: string; }
export interface HistoryPage { entries: ConversationEntry[]; next_cursor: string | null; }
export interface NativeServerRequest { id: number | string; method: string; params: any; }
export interface PendingNativeRequest extends NativeServerRequest { key: string; projectId: string; sessionId: string | null; receivedAt?: string; }
export interface SessionIssueContext {
  id: string; number: number; identifier: string; title: string; status: ItemStatus;
  priority: 'low' | 'normal' | 'high'; issueType: IssueType; ownerId: IssueOwnerId;
  body: string; acceptance: string; revision: number;
}
export interface SessionDefinition {
  id: string; kind: SessionKind; primaryIssueId: string | null; name: string; instructions: string; tools: SessionTool[];
  revision: number; model?: string | null; reasoningEffort?: string | null; skills?: SkillSelection[]; plugins?: PluginSelection[];
  createdAt?: string; updatedAt?: string;
}
export interface SessionSaveInput {
  id?: string; kind?: SessionKind; primaryIssueId?: string | null; name?: string; instructions?: string; tools?: SessionTool[];
  revision?: number; model?: string | null; reasoningEffort?: string | null; skills?: SkillSelection[]; plugins?: PluginSelection[];
}
export interface SessionView extends SessionDefinition {
  nativeThreadId: string | null; status: SessionStatus; historyPending?: boolean; createdAt: string; updatedAt: string;
}
export interface ProjectSummary { id: string; name: string; root: string; status: ProjectStatus; mode: RunMode; updatedAt: string; template?: ProjectTemplate; unavailable?: string; }
export interface TaskView {
  resumeActionId?: string;
  userMessage?: true;
  canSteer?: true;
  steering?: 'sending' | 'unknown' | 'accepted';
  workContext?: import('./project-items.js').StoredWorkContext;
  blockedByReviewIds?: string[];
  id: string; sessionId: string; instruction: string; status: TaskStatus; turnId: string | null;
  nativeThreadId: string | null; attempt: number; input: unknown; result: unknown; error: string | null;
  createdAt: string; finishedAt: string | null;
  provenance?: ExecutionProvenance;
}
export interface ExecutionProvenance {
  requestedReasoningEffort?: string | null; resolvedReasoningEffort?: string | null;
  requestedModel: string | null; actualModel: string | null; native: NativeRuntimeInfo;
  skills: { name: string; path: string; contentSha256: string | null }[];
  plugins: { id: string; source: string | null; originalSource: string | null; manifestPath: string | null; manifestVersion: string | null; manifestSha256: string | null }[];
}
export interface Activity { id: number; sessionId: string | null; taskId: string | null; kind: string; text: string; createdAt: string; }
export interface ProjectSnapshot {
  project: ProjectSummary; sessions: SessionView[]; tasks: TaskView[]; activities: Activity[];
  conversation?: ConversationEntry[]; requests?: PendingNativeRequest[]; humanReviews?: HumanReviewView[]; managementRevision?: number;
}
export interface NativeRuntimeInfo { executable: string | null; version: string | null; initialize: Record<string, unknown> | null; }
export interface RuntimeStatus {
  connected: boolean;
  authenticated: boolean;
  accountLabel: string | null;
  error: string | null;
  version?: string;
  native?: NativeRuntimeInfo;
  mode?: RunMode;
  login?: { requestId: string; phase: 'opening' | 'waiting' };
  loginError?: string;
}
export interface AppSnapshot { generation?: number; revision?: number; projects: ProjectSummary[]; selected: ProjectSnapshot | null; runtime: RuntimeStatus | null; account?: RuntimeStatus | null; agentRuntime?: AgentRuntimeState | null; }
export type AppUpdate = { kind: 'full'; snapshot: AppSnapshot } | {
  kind: 'delta'; generation: number; revision: number; baseRevision: number; projectId: string;
  projects: ProjectSummary[]; runtime: RuntimeStatus | null; account?: RuntimeStatus | null; agentRuntime?: AgentRuntimeState | null;
  selected: Omit<ProjectSnapshot, 'conversation'>; entries: ConversationEntry[];
};
export type AppCommand =
  | import('./feed.js').FeedCommand
  | import('./feed.js').FeedExecutionComparisonQuery
  | { type: 'get_notes' }
  | { type: 'get_personal_todos' }
  | { type: 'save_personal_todo'; item: import('./personal-todos.js').PersonalTodo }
  | { type: 'delete_personal_todo'; id: string }
  | { type: 'update_note'; input: import('./notes.js').NoteMutation }
  | { type: 'search_project_items'; projectId: string; query?: import('./project-items.js').ItemQuery }
  | { type: 'get_project_item'; projectId: string; itemId: string; cursor?: string; limit?: number; commentId?: string }
  | { type: 'update_project_item'; projectId: string; input: import('./project-items.js').ItemMutation }
  | { type: 'snapshot'; projectId?: string; background?: boolean }
  | { type: 'create_project'; name: string; root: string; template?: ProjectTemplate }
  | { type: 'rename_project'; projectId: string; name: string }
  | { type: 'delete_project'; projectId: string; confirmedRoot?: string }
  | { type: 'decide_review'; projectId: string; reviewId: string; version: number; bundleHash: string; decision: ReviewDecision['decision']; comment: string }
  | { type: 'withdraw_review'; projectId: string; reviewId: string; version: number; bundleHash: string }
  | { type: 'cancel_review_task'; projectId: string; taskId: string }
  | { type: 'trust_hooks'; projectId: string; hooks: { key: string; currentHash: string }[] }
  | { type: 'save_session'; projectId: string; session: SessionSaveInput }
  | { type: 'delete_session'; projectId: string; sessionId: string }
  | { type: 'catalog'; projectId: string; sessionId?: string }
  | { type: 'send_message'; projectId: string; sessionId?: string; issueId?: string; input: NativeInput[]; mode: RunMode; work_context?: import('./project-items.js').WorkContext }
  | { type: 'steer_session_message'; projectId: string; sessionId: string; taskId: string; activeTaskId: string; expectedTurnId: string }
  | { type: 'read_history'; projectId: string; sessionId: string }
  | { type: 'respond_native'; projectId: string; requestKey: string; result: unknown }
  | { type: 'start'; projectId: string; sessionId?: string; issueId?: string; instruction: string; mode: RunMode; work_context?: import('./project-items.js').WorkContext }
  | { type: 'pause_session'; projectId: string; sessionId: string }
  | { type: 'resume_session'; projectId: string; sessionId: string }
  | { type: 'stop_session'; projectId: string; sessionId: string }
  | { type: 'reset_sessions'; projectId: string; confirmed: boolean }
  | { type: 'connect'; projectId: string }
  | { type: 'connect_account' }
  | { type: 'login' }
  | { type: 'cancel_account_login'; requestId: string }
  | { type: 'set_agent_runtime'; agent: NativeAgentId; executable?: string | null }
  | { type: 'retry_task'; projectId: string; taskId: string; confirmed: boolean };
export interface AppReply { feed?: import('./feed.js').FeedCommandResult; feedExecutionComparison?: import('./feed.js').FeedExecutionComparison; snapshot: AppSnapshot; projectCreated?: boolean; authUrl?: string; catalog?: CapabilityCatalog; historyPending?: boolean; projectItems?: import('./project-items.js').ItemPage; projectItem?: import('./project-items.js').ItemDetail; itemReceipt?: import('./project-items.js').ItemReceipt; personalTodos?: import('./personal-todos.js').PersonalTodo[]; notes?: import('./notes.js').NotesSnapshot; noteId?: string; }
export interface CommandEnvelope { id: string; command: AppCommand; }
export interface CommandReceipt {
  id: string; status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'unknown';
  result?: AppReply; error?: string;
}
export interface DesktopApi {
  getEngineAutostart(): Promise<boolean>;
  setEngineAutostart(enabled: boolean): Promise<boolean>;
  setTheme?(theme: 'light' | 'dark' | 'violet'): Promise<void>;
  canvases?(command: import('./canvases.js').CanvasCommand): Promise<import('./canvases.js').CanvasReply>;
  comfyWorkspace?(command: import('./comfy-workspace.js').ComfyWorkspaceCommand): Promise<import('./comfy-workspace.js').ComfyWorkspaceReply>;
  comfyProviders?(request: import('./comfy-providers.js').ProviderSettingsRequest): Promise<import('./comfy-providers.js').ProviderSettingsReply>;
  subscribeFeed(listener: (snapshot: import('./feed.js').FeedSnapshot) => void): () => void;
  setFeedUnsaved(dirty: boolean): Promise<void>;
  documentMedia?(command: import('./document-media.js').DocumentMediaCommand): Promise<import('./document-media.js').DocumentMediaReply>;
  setUnsaved?(projectId: string, dirty: boolean): Promise<void>;
  openExternal?(url: string): Promise<void>;
  command(envelope: CommandEnvelope): Promise<AppReply>;
  inspect(id: string): Promise<CommandReceipt>;
  chooseDirectory(): Promise<string | null>;
  subscribe(listener: (update: AppUpdate) => void): () => void;
  panel(command: PanelCommand): Promise<PanelSnapshot>;
  subscribePanels(listener: (snapshot: PanelSnapshot) => void): () => void;
  chooseAttachments(projectId: string, sessionId: string): Promise<NativeInput[]>;
  previewAttachment?(projectId: string, sessionId: string, artifactId: string, thumbnail: boolean): Promise<import('./attachment-preview.js').AttachmentPreview | null>;
  choosePanelFile(projectId: string, sessionId: string, generation: number): Promise<string | null>;
}
declare global { interface Window { mixcat: DesktopApi; } }
