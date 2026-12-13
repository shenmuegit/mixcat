import type {
  AppReply, AppSnapshot, CommandReceipt, DesktopApi, NodeView, ProjectSnapshot, ProjectSummary,
} from '../../../src/shared/types.js';
import type { FeedSnapshot } from '../../../src/shared/feed.js';

const project: ProjectSummary = {
  id: 'rust-workbench', name: 'Rust 工作台验证', root: 'verification-project',
  status: 'idle', mode: 'codex', updatedAt: '2026-12-11T00:00:00.000Z',
};
const node: NodeView = {
  id: 'conversation', name: '验证会话', instructions: '', tools: [], resultSchema: {},
  position: { x: 160, y: 150 }, revision: 1, model: null, skills: [], plugins: [],
  threadId: null, status: 'idle',
};
const selected: ProjectSnapshot = {
  project, nodes: [node], tasks: [], handoffs: [], activities: [],
  edges: [], groups: [], conversation: [], requests: [], messages: [],
  humanReviews: [], reviewPolicy: { revision: 0, checkpoints: [] },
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
        projectId: command.projectId, nodeId: command.nodeId,
        revision: 0, generation: 1, panels: [], activePanelId: null,
      };
    },
  };
}
