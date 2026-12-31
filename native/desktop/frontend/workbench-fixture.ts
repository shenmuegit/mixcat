import {
  SESSION_TOOLS,
  type AppReply, type AppSnapshot, type CommandReceipt, type DesktopApi,
  type ProjectSnapshot, type ProjectSummary, type SessionView,
} from '../../../src/shared/types.js';
import type { FeedSnapshot } from '../../../src/shared/feed.js';
import type { ItemSummary, ProjectItem } from '../../../src/shared/project-items.js';

const project: ProjectSummary = {
  id: 'rust-workbench', name: 'Rust 工作台验证', root: 'verification-project',
  status: 'idle', mode: 'codex', updatedAt: '2026-12-11T00:00:00.000Z',
};
const session: SessionView = {
  id: 'conversation', kind: 'chat', primaryIssueId: null, name: '验证会话',
  instructions: '', tools: [...SESSION_TOOLS], revision: 1, model: null,
  reasoningEffort: null, skills: [], plugins: [], nativeThreadId: null, status: 'idle',
  createdAt: '2026-12-11T00:00:00.000Z', updatedAt: '2026-12-11T00:00:00.000Z',
};
const issue: ProjectItem = {
  id: 'issue-1', kind: 'issue', number: 1, title: '验证 Issue 执行工作区',
  body: '验证单屏进入 Issue 专属会话', acceptance: '顶栏与会话面板正常渲染',
  status: 'open', priority: 'normal', ownerId: 'agent',
  parentId: null, position: 0, issueType: 'task', path: null,
  archived: false, revision: 1,
  createdAt: '2026-12-11T00:00:00.000Z', updatedAt: '2026-12-11T00:00:00.000Z',
  comments: [],
};
const { body: issueBody, acceptance: _issueAcceptance, comments: _issueComments, ...issueRest } = issue;
const issueSummary: ItemSummary = { ...issueRest, excerpt: issueBody };
const selected: ProjectSnapshot = {
  project, sessions: [session], tasks: [], activities: [],
  conversation: [], requests: [], humanReviews: [], managementRevision: 1,
};
const feed: FeedSnapshot = {
  generation: 1, revision: 0, unreadCount: 0, collections: [], runsNeedingAttention: [], storageError: null,
};

/** Trusted candidate data for the renderer verification entry. */
export function createWorkbenchFixtureApi(): DesktopApi {
  let projectOpened = false, removed = false;
  const receipts = new Map<string, CommandReceipt>();
  const snapshot = (): AppSnapshot => structuredClone({
    generation: 1, revision: removed ? 1 : 0, projects: removed ? [] : [project],
    selected: projectOpened ? selected : null, runtime: null, account: null,
  });

  let engineAutostart = false;
  return {
    async getEngineAutostart() { return engineAutostart; },
    async setEngineAutostart(enabled) { engineAutostart = enabled; return engineAutostart; },
    async command(envelope) {
      let reply: AppReply;
      if (envelope.command.type === 'snapshot') {
        if (envelope.command.projectId) {
          if (envelope.command.projectId !== project.id) throw Error('验证项目不存在。');
          projectOpened = true;
        }
        reply = { snapshot: snapshot() };
      } else if (envelope.command.type === 'search_project_items') {
        if (envelope.command.projectId !== project.id) throw Error('验证项目不存在。');
        const query = envelope.command.query;
        const matched = !query?.archived && (!query?.kind || query.kind === 'issue') ? [structuredClone(issueSummary)] : [];
        reply = {
          snapshot: snapshot(),
          projectItems: { items: matched, nextCursor: null, revision: 1, total: matched.length, documentWarnings: [] },
        };
      } else if (envelope.command.type === 'get_project_item') {
        if (envelope.command.projectId !== project.id || envelope.command.itemId !== issue.id) {
          throw Error('验证工作项不存在。');
        }
        reply = {
          snapshot: snapshot(),
          projectItem: {
            item: structuredClone(issue), hash: null, error: null,
            references: [], backlinks: [], events: [], taskIds: [],
          },
        };
      } else if (envelope.command.type === 'delete_project') {
        if (envelope.command.projectId !== project.id || envelope.command.confirmedRoot !== project.root)
          throw Error('删除目标与验证项目不匹配。');
        removed = true;
        projectOpened = false;
        reply = { snapshot: snapshot() };
      } else if (envelope.command.type === 'feed_snapshot') {
        reply = { snapshot: snapshot(), feed: { snapshot: structuredClone(feed) } };
      } else {
        throw Error('验证工作台尚未接入该操作。');
      }
      receipts.set(envelope.id, { id: envelope.id, status: 'succeeded', result: structuredClone(reply) });
      return reply;
    },
    async inspect(id) {
      return structuredClone(receipts.get(id) ?? { id, status: 'unknown' });
    },
    subscribe: () => () => {},
    subscribeFeed: () => () => {},
    subscribePanels: () => () => {},
    async setTheme() {},
    async setUnsaved() {},
    async setFeedUnsaved() {},
    async chooseDirectory() { return null; },
    async chooseAttachments() { return []; },
    async choosePanelFile() { return null; },
    async panel(command) {
      if (!['bind', 'list', 'layout'].includes(command.type)) throw Error('验证工作台尚未接入该操作。');
      return {
        projectId: command.projectId, sessionId: command.sessionId,
        revision: 0, generation: 1, panels: [], activePanelId: null,
      };
    },
  };
}
