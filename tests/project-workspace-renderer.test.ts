import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import App from '../src/renderer/App.js';
import { ComfyWorkspace } from '../src/renderer/ComfyWorkspace.js';
import { IssueSessionWorkspace } from '../src/renderer/IssueSessionWorkspace.js';
import { ProjectWorkspace } from '../src/renderer/ProjectManagement.js';
import { ProjectSidebarNav } from '../src/renderer/ProjectSidebarNav.js';
import { ReferenceEditor } from '../src/renderer/ReferenceEditor.js';
import { SessionPane } from '../src/renderer/SessionPane.js';
import type { ItemDetail, ItemSummary, ProjectItem } from '../src/shared/project-items.js';
import type { AppCommand, AppReply, AppSnapshot, CommandEnvelope, DesktopApi, ProjectSnapshot, ProjectSummary, SessionView } from '../src/shared/types.js';
import { mountInteractive, type VNode } from './fixtures/interactive-react.js';

function textOfNode(node: VNode | string): string {
  return typeof node === 'string' ? node : node.children.map(textOfNode).join('');
}

function findVisible(roots: (VNode | string)[], predicate: (node: VNode) => boolean): VNode[] {
  const matches: VNode[] = [];
  const visit = (nodes: (VNode | string)[]) => {
    for (const item of nodes) {
      if (typeof item === 'string') continue;
      if (item.props?.hidden === true) continue;
      if (predicate(item)) matches.push(item);
      visit(item.children);
    }
  };
  visit(roots);
  return matches;
}

function findVisibleButton(roots: (VNode | string)[], label: string): VNode {
  const button = findVisible(roots, n => n.type === 'button' && (
    textOfNode(n).trim() === label || n.props['aria-label'] === label
  ))[0];
  assert.ok(button, `Expected visible button "${label}" to exist`);
  return button;
}

function makeIssue(overrides: Partial<ProjectItem> & Pick<ProjectItem, 'id' | 'number' | 'title'>): ProjectItem {
  return {
    kind: 'issue',
    body: '',
    acceptance: '',
    status: 'open',
    priority: 'normal',
    ownerId: null,
    parentId: null,
    position: 0,
    issueType: 'task',
    path: null,
    archived: false,
    revision: 1,
    createdAt: '2026-12-31T08:00:00.000Z',
    updatedAt: '2026-12-31T08:00:00.000Z',
    comments: [],
    ...overrides,
  };
}

function toSummary(item: ProjectItem): ItemSummary {
  const { body, acceptance: _acceptance, comments: _comments, ...rest } = item;
  return { ...rest, excerpt: body.slice(0, 120) };
}

function toDetail(item: ProjectItem, extra: Partial<ItemDetail> = {}): ItemDetail {
  return {
    item: structuredClone(item),
    hash: null,
    error: null,
    references: [],
    backlinks: [],
    events: [],
    taskIds: [],
    ...extra,
  };
}

function createDomEnvironment(mixcat: DesktopApi) {
  const hadWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const hadDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const hadRaf = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame');
  const hadCancelRaf = Object.getOwnPropertyDescriptor(globalThis, 'cancelAnimationFrame');
  const hadMutationObserver = Object.getOwnPropertyDescriptor(globalThis, 'MutationObserver');
  const hadResizeObserver = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver');
  const listeners = new Map<string, Set<(event: any) => void>>();
  const activeTimers = new Set<ReturnType<typeof globalThis.setTimeout>>();
  const activeIntervals = new Set<ReturnType<typeof globalThis.setInterval>>();

  const win: any = {
    mixcat,
    location: { href: 'http://localhost/' },
    confirm: () => true,
    setTimeout(fn: (...args: any[]) => void, ms?: number, ...args: any[]) {
      const handle = globalThis.setTimeout((...inner: any[]) => {
        activeTimers.delete(handle);
        fn(...inner);
      }, ms, ...args);
      activeTimers.add(handle);
      return handle;
    },
    clearTimeout(handle: any) {
      activeTimers.delete(handle);
      globalThis.clearTimeout(handle);
    },
    setInterval(fn: (...args: any[]) => void, ms?: number, ...args: any[]) {
      const handle = globalThis.setInterval(fn, ms, ...args);
      activeIntervals.add(handle);
      return handle;
    },
    clearInterval(handle: any) {
      activeIntervals.delete(handle);
      globalThis.clearInterval(handle);
    },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener(type: string, fn: (event: any) => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: (event: any) => void) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event: { type: string; defaultPrevented?: boolean; preventDefault?: () => void }) {
      let prevented = false;
      const wrapped = {
        ...event,
        get defaultPrevented() { return prevented; },
        preventDefault() { prevented = true; },
      };
      for (const fn of listeners.get(event.type) ?? []) fn(wrapped);
      return !prevented;
    },
  };

  const docListeners = new Map<string, Set<(event: any) => void>>();
  const doc: any = {
    hasFocus: () => false,
    hidden: false,
    visibilityState: 'visible',
    activeElement: null,
    body: { nodeType: 1 },
    addEventListener(type: string, fn: (event: any) => void) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: (event: any) => void) {
      docListeners.get(type)?.delete(fn);
    },
    dispatchEvent(event: { type: string; target?: any; key?: string; defaultPrevented?: boolean; preventDefault?: () => void }) {
      let prevented = false;
      const wrapped = {
        ...event,
        get defaultPrevented() { return prevented; },
        preventDefault() { prevented = true; },
      };
      for (const fn of docListeners.get(event.type) ?? []) fn(wrapped);
      return !prevented;
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
  };

  Object.defineProperty(globalThis, 'window', { configurable: true, value: win });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: doc });
  Object.defineProperty(globalThis, 'requestAnimationFrame', { configurable: true, value: (cb: () => void) => { cb(); return 1; } });
  Object.defineProperty(globalThis, 'cancelAnimationFrame', { configurable: true, value: () => {} });
  Object.defineProperty(globalThis, 'MutationObserver', {
    configurable: true,
    value: class MockMutationObserver {
      observe() {}
      disconnect() {}
      takeRecords() { return []; }
    },
  });
  Object.defineProperty(globalThis, 'ResizeObserver', {
    configurable: true,
    value: class MockResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  });

  return () => {
    for (const handle of activeTimers) globalThis.clearTimeout(handle);
    activeTimers.clear();
    for (const handle of activeIntervals) globalThis.clearInterval(handle);
    activeIntervals.clear();
    if (hadWindow) Object.defineProperty(globalThis, 'window', hadWindow);
    else delete (globalThis as any).window;
    if (hadDocument) Object.defineProperty(globalThis, 'document', hadDocument);
    else delete (globalThis as any).document;
    if (hadRaf) Object.defineProperty(globalThis, 'requestAnimationFrame', hadRaf);
    else delete (globalThis as any).requestAnimationFrame;
    if (hadCancelRaf) Object.defineProperty(globalThis, 'cancelAnimationFrame', hadCancelRaf);
    else delete (globalThis as any).cancelAnimationFrame;
    if (hadMutationObserver) Object.defineProperty(globalThis, 'MutationObserver', hadMutationObserver);
    else delete (globalThis as any).MutationObserver;
    if (hadResizeObserver) Object.defineProperty(globalThis, 'ResizeObserver', hadResizeObserver);
    else delete (globalThis as any).ResizeObserver;
  };
}

async function flush(mounted: ReturnType<typeof mountInteractive>, ticks = 6): Promise<(VNode | string)[]> {
  let roots = mounted.render();
  for (let i = 0; i < ticks; i++) {
    await Promise.resolve();
    roots = mounted.render();
  }
  return roots;
}

function createMockBackend(initial: {
  projects?: ProjectSummary[];
  selected?: ProjectSnapshot | null;
  itemsByProject?: Record<string, ProjectItem[]>;
  detailsByItemId?: Record<string, Partial<ItemDetail>>;
  documentWarningsByProject?: Record<string, string[]>;
}) {
  const commands: AppCommand[] = [];
  let projects = structuredClone(initial.projects ?? []);
  let selected = structuredClone(initial.selected ?? null);
  const itemsByProject = structuredClone(initial.itemsByProject ?? {});
  const detailsByItemId = structuredClone(initial.detailsByItemId ?? {});
  const warningsByProject = structuredClone(initial.documentWarningsByProject ?? {});
  let sessionCounter = 10;
  let itemCounter = 10;

  const snapshot = (): AppSnapshot => ({
    generation: 1,
    revision: commands.length + 1,
    projects: structuredClone(projects),
    selected: structuredClone(selected),
    runtime: { connected: true, authenticated: true, accountLabel: 'tester', error: null, mode: 'codex' },
  });

  const api: DesktopApi = {
    async getEngineAutostart() { return false; },
    async setEngineAutostart(enabled) { return enabled; },
    subscribeFeed() { return () => {}; },
    async setFeedUnsaved() {},
    async setUnsaved() {},
    async chooseDirectory() { return 'G:/projects/created'; },
    async inspect(id) { return { id, status: 'unknown' }; },
    subscribe() { return () => {}; },
    async panel(command) {
      return {
        projectId: command.projectId,
        sessionId: command.sessionId,
        revision: 1,
        generation: 1,
        panels: [],
        activePanelId: null,
      };
    },
    subscribePanels() { return () => {}; },
    async chooseAttachments() { return []; },
    async choosePanelFile() { return null; },
    async command(envelope: CommandEnvelope): Promise<AppReply> {
      const { command } = envelope;
      commands.push(structuredClone(command));
      if (command.type === 'feed_snapshot') {
        return {
          snapshot: snapshot(),
          feed: { snapshot: { generation: 1, revision: 1, collections: [], activeCollection: null, notionDirectory: { roots: {}, children: {} } } as any },
        };
      }
      if (command.type === 'snapshot') {
        if (command.projectId) {
          const summary = projects.find(p => p.id === command.projectId);
          if (summary && selected?.project.id !== summary.id) {
            selected = {
              project: structuredClone(summary),
              sessions: summary.template === 'comfyui'
                ? [{
                    id: 'comfy-assistant', kind: 'comfy', primaryIssueId: null, name: 'ComfyUI 助手',
                    instructions: '', tools: ['get_project_context'], revision: 1, nativeThreadId: null,
                    status: 'idle', createdAt: summary.updatedAt, updatedAt: summary.updatedAt,
                  }]
                : [{
                    id: `default-${summary.id}`, kind: 'chat', primaryIssueId: null, name: '默认会话',
                    instructions: '', tools: ['get_project_context'], revision: 1, nativeThreadId: null,
                    status: 'idle', createdAt: summary.updatedAt, updatedAt: summary.updatedAt,
                  }],
              tasks: [],
              activities: [],
              managementRevision: 1,
            };
          }
        }
        return { snapshot: snapshot() };
      }
      if (command.type === 'create_project') {
        const now = '2026-12-31T09:00:00.000Z';
        const createdSummary: ProjectSummary = {
          id: 'proj-created',
          name: command.name,
          root: command.root,
          status: 'idle',
          mode: 'codex',
          updatedAt: now,
          ...(command.template ? { template: command.template } : {}),
        };
        projects = [createdSummary, ...projects.filter(p => p.id !== createdSummary.id)];
        selected = {
          project: createdSummary,
          sessions: [{
            id: 'chat-default',
            kind: 'chat',
            primaryIssueId: null,
            name: '默认会话',
            instructions: '',
            tools: ['get_project_context', 'read_history', 'request_review', 'get_review', 'search_project_items', 'get_project_item', 'update_project_item'],
            revision: 1,
            nativeThreadId: null,
            status: 'idle',
            createdAt: now,
            updatedAt: now,
          }],
          tasks: [],
          activities: [],
          managementRevision: 1,
        };
        itemsByProject[createdSummary.id] ??= [];
        return { snapshot: snapshot(), projectCreated: true };
      }
      if (command.type === 'rename_project') {
        projects = projects.map(p => p.id === command.projectId ? { ...p, name: command.name } : p);
        if (selected?.project.id === command.projectId) selected.project.name = command.name;
        return { snapshot: snapshot() };
      }
      if (command.type === 'delete_project') {
        projects = projects.filter(p => p.id !== command.projectId);
        if (selected?.project.id === command.projectId) selected = null;
        return { snapshot: snapshot() };
      }
      if (command.type === 'reset_sessions') {
        if (selected?.project.id === command.projectId) {
          const now = '2026-12-31T10:00:00.000Z';
          selected = {
            ...selected,
            sessions: selected.project.template === 'comfyui'
              ? [{
                  id: 'comfy-assistant',
                  kind: 'comfy',
                  primaryIssueId: null,
                  name: 'ComfyUI 助手',
                  instructions: '',
                  tools: ['get_project_context'],
                  revision: 1,
                  nativeThreadId: null,
                  status: 'idle',
                  createdAt: now,
                  updatedAt: now,
                }]
              : [{
                  id: 'chat-reset-default',
                  kind: 'chat',
                  primaryIssueId: null,
                  name: '默认会话',
                  instructions: '',
                  tools: ['get_project_context'],
                  revision: 1,
                  nativeThreadId: null,
                  status: 'idle',
                  createdAt: now,
                  updatedAt: now,
                }],
            tasks: [],
            conversation: [],
          };
        }
        return { snapshot: snapshot() };
      }
      if (command.type === 'save_session') {
        if (!selected || selected.project.id !== command.projectId) throw new Error('项目未打开。');
        const now = '2026-12-31T09:30:00.000Z';
        const existing = command.session.id ? selected.sessions.find(s => s.id === command.session.id) : undefined;
        if (existing) {
          Object.assign(existing, {
            ...command.session,
            name: command.session.name ?? existing.name,
            revision: existing.revision + 1,
            updatedAt: now,
          });
        } else {
          const nextId = command.session.id ?? `session-${++sessionCounter}`;
          const created: SessionView = {
            id: nextId,
            kind: command.session.kind ?? 'chat',
            primaryIssueId: command.session.primaryIssueId ?? null,
            name: command.session.name ?? '新会话',
            instructions: command.session.instructions ?? '',
            tools: command.session.tools ?? ['get_project_context'],
            revision: 1,
            model: command.session.model ?? null,
            reasoningEffort: command.session.reasoningEffort ?? null,
            skills: command.session.skills ?? [],
            plugins: command.session.plugins ?? [],
            nativeThreadId: null,
            status: 'idle',
            createdAt: now,
            updatedAt: now,
          };
          selected.sessions.push(created);
        }
        return { snapshot: snapshot() };
      }
      if (command.type === 'delete_session') {
        if (selected?.project.id === command.projectId) {
          selected.sessions = selected.sessions.filter(s => s.id !== command.sessionId);
        }
        return { snapshot: snapshot() };
      }
      if (command.type === 'search_project_items') {
        const list = (itemsByProject[command.projectId] ?? []).filter(item => {
          if (command.query?.archived !== undefined && item.archived !== command.query.archived) return false;
          if (command.query?.kind && item.kind !== command.query.kind) return false;
          if (command.query?.text) {
            const q = command.query.text.toLowerCase();
            return item.title.toLowerCase().includes(q) || item.body.toLowerCase().includes(q);
          }
          return true;
        });
        return {
          snapshot: snapshot(),
          projectItems: {
            items: list.map(toSummary),
            nextCursor: null,
            revision: selected?.managementRevision ?? 1,
            total: list.length,
            documentWarnings: warningsByProject[command.projectId] ?? [],
          },
        };
      }
      if (command.type === 'get_project_item') {
        const list = itemsByProject[command.projectId] ?? [];
        const found = list.find(i => i.id === command.itemId);
        if (!found) throw new Error('找不到工作项。');
        return { snapshot: snapshot(), projectItem: toDetail(found, detailsByItemId[found.id]) };
      }
      if (command.type === 'update_project_item') {
        const list = itemsByProject[command.projectId] ?? (itemsByProject[command.projectId] = []);
        const { input } = command;
        if (input.operation === 'create') {
          const kind = input.kind ?? 'issue';
          const num = list.filter(i => i.kind === kind).reduce((m, i) => Math.max(m, i.number), 0) + 1;
          const created = makeIssue({
            id: `${kind}-${++itemCounter}`,
            kind,
            number: num,
            title: input.title ?? '未命名',
            body: input.body ?? '',
            acceptance: input.acceptance ?? '',
            priority: input.priority ?? 'normal',
            ownerId: input.ownerId ?? null,
            parentId: input.parentId ?? null,
            issueType: input.issueType ?? 'task',
            status: kind === 'document' ? 'active' : 'open',
            path: kind === 'document' ? `docs/doc-${num}.md` : null,
          });
          list.push(created);
          if (selected?.project.id === command.projectId) selected.managementRevision = (selected.managementRevision ?? 1) + 1;
          return {
            snapshot: snapshot(),
            projectItem: toDetail(created),
            itemReceipt: { accepted: true, requestId: input.request_id, itemId: created.id, revision: created.revision },
          };
        }
        const target = list.find(i => i.id === input.id);
        if (!target) throw new Error('找不到工作项。');
        if (input.expected_revision !== undefined && input.expected_revision !== target.revision) {
          throw new Error('工作项已更新，版本冲突；请重新读取后保存。');
        }
        if (input.operation === 'edit') {
          const nextStatus = input.status ?? target.status;
          const wasEnded = target.status === 'done' || target.status === 'canceled';
          const nextEnded = nextStatus === 'done' || nextStatus === 'canceled';
          const reason = (input.reason ?? '').trim();
          if (nextEnded && nextStatus !== target.status && !reason) throw new Error('完成或取消需要填写处理说明。');
          if (wasEnded && !nextEnded && !reason) throw new Error('重开需要填写说明。');
          if (nextEnded) {
            const hasUnfinishedChild = list.some(c => c.kind === 'issue' && !c.archived && c.parentId === target.id && c.status !== 'done' && c.status !== 'canceled');
            if (hasUnfinishedChild) throw new Error('仍有未完成子项，不能结束父 Issue。');
          }
          Object.assign(target, {
            ...(input.title !== undefined ? { title: input.title } : {}),
            ...(input.body !== undefined ? { body: input.body } : {}),
            ...(input.acceptance !== undefined ? { acceptance: input.acceptance } : {}),
            ...(input.priority !== undefined ? { priority: input.priority } : {}),
            ...(input.ownerId !== undefined ? { ownerId: input.ownerId } : {}),
            ...(input.issueType !== undefined ? { issueType: input.issueType } : {}),
            status: nextStatus,
            revision: target.revision + 1,
            updatedAt: '2026-12-31T10:15:00.000Z',
          });
        } else if (input.operation === 'reopen') {
          if (!(input.reason ?? '').trim()) throw new Error('重开需要填写说明。');
          target.status = 'open';
          target.revision += 1;
        }
        if (selected?.project.id === command.projectId) selected.managementRevision = (selected.managementRevision ?? 1) + 1;
        return {
          snapshot: snapshot(),
          projectItem: toDetail(target),
          itemReceipt: { accepted: true, requestId: input.request_id, itemId: target.id, revision: target.revision },
        };
      }
      return { snapshot: snapshot() };
    },
  };

  return { api, commands, getItems: (pid: string) => itemsByProject[pid] ?? [], getSelected: () => selected };
}

test('CreateProject has no workflow template options, dispatches template-less create_project, and switches workspace-sidebar to ProjectSidebarNav with 默认会话 selected', async t => {
  const backend = createMockBackend({ projects: [] });
  const cleanup = createDomEnvironment(backend.api);
  t.after(cleanup);

  const mounted = mountInteractive(() => createElement(App), { runEffects: true });
  let roots = await flush(mounted);

  // Open CreateProject dialog from empty workspace
  findVisibleButton(roots, '新建项目').props.onClick();
  roots = await flush(mounted);

  const dialogNode = findVisible(roots, n => n.type === 'dialog')[0];
  assert.ok(dialogNode, 'Expected CreateProject dialog');
  const dialogText = textOfNode(dialogNode);
  assert.match(dialogText, /项目名称/);
  assert.match(dialogText, /项目目录/);
  assert.doesNotMatch(dialogText, /工作流模板|个节点|TemplateSetup|项目目标/);
  const radios = findVisible([dialogNode], n => n.type === 'input' && n.props.type === 'radio');
  assert.equal(radios.length, 0, 'CreateProject must not render any template radio options');

  const inputs = findVisible([dialogNode], n => n.type === 'input');
  assert.equal(inputs.length, 2, 'CreateProject has only project name and project directory inputs');
  inputs[0].props.onChange({ target: { value: 'B1 统一项目' } });
  inputs[1].props.onChange({ target: { value: 'G:/projects/b1-demo' } });
  roots = await flush(mounted);

  const updatedDialog = findVisible(roots, n => n.type === 'dialog')[0];
  const createForm = findVisible([updatedDialog], n => n.type === 'form')[0];
  await createForm.props.onSubmit({ preventDefault() {} });
  roots = await flush(mounted);

  const createCmd = backend.commands.find(cmd => cmd.type === 'create_project');
  assert.deepEqual(createCmd, {
    type: 'create_project',
    name: 'B1 统一项目',
    root: 'G:/projects/b1-demo',
  });

  // Anti-Goal: only one workspace-sidebar exists, and it now renders ProjectSidebarNav (not #sidebar-project-list)
  const sidebars = findVisible(roots, n => n.type === 'aside' && String(n.props.className ?? '').includes('workspace-sidebar'));
  assert.equal(sidebars.length, 1, 'Must never render multiple workspace sidebars side by side');
  assert.equal(findVisible(sidebars, n => n.props.id === 'sidebar-project-list').length, 0, 'Project list must be replaced by ProjectSidebarNav when a project is open');
  assert.equal(findVisible(roots, n => n.type === ProjectSidebarNav).length, 1, 'ProjectSidebarNav renders inside workspace-sidebar');

  // Default chat session (默认会话) is selected in the main workspace
  const activeNavItems = findVisible(sidebars, n => n.type === 'button' && n.props['aria-current'] === 'page');
  assert.equal(activeNavItems.length, 1);
  assert.match(textOfNode(activeNavItems[0]), /默认会话/);

  const mainHeadings = findVisible(roots, n => n.type === 'h2');
  assert.ok(mainHeadings.some(h => textOfNode(h).includes('默认会话')), 'Main workspace displays 默认会话 SessionPane');
});

test('ProjectSidebarNav creates 临时会话 1 via ＋ 新建临时会话, switches chat sessions preserving drafts, and clicking unstarted I-1 shows Issue top bar & draft composer', async t => {
  const issue1 = makeIssue({
    id: 'issue-1',
    number: 1,
    title: '实现左侧任务树联动',
    acceptance: '点击未启动的 Issue 右侧展示顶部上下文栏与空态输入框',
    status: 'open',
    priority: 'high',
  });
  const issueDone = makeIssue({
    id: 'issue-done',
    number: 2,
    title: '已归档完成的历史任务',
    status: 'done',
  });
  const projectSummary: ProjectSummary = {
    id: 'p1',
    name: '主项目',
    root: 'G:/projects/main',
    status: 'idle',
    mode: 'codex',
    updatedAt: '2026-12-31T08:00:00.000Z',
  };
  const backend = createMockBackend({
    projects: [projectSummary],
    selected: {
      project: projectSummary,
      sessions: [{
        id: 'chat-default',
        kind: 'chat',
        primaryIssueId: null,
        name: '默认会话',
        instructions: '',
        tools: ['get_project_context'],
        revision: 1,
        nativeThreadId: null,
        status: 'running',
        createdAt: '2026-12-31T08:00:00.000Z',
        updatedAt: '2026-12-31T08:00:00.000Z',
      }],
      tasks: [],
      activities: [],
      humanReviews: [{
        id: 'rev-1', projectId: 'p1', kind: 'review', version: 1, requestId: 'r1',
        sessionId: 'chat-default', taskId: 't1', nativeThreadId: 'th1', turnId: 'tu1', callId: 'c1',
        title: '核对方案', content: '请核对', attachments: [], sourceFiles: [], bundleHash: 'h1',
        status: 'pending', createdAt: '2026-12-31T08:00:00.000Z', decision: null, supersededBy: null,
      }],
      managementRevision: 1,
    },
    itemsByProject: { p1: [issue1, issueDone] },
    documentWarningsByProject: { p1: ['docs/missing.md 缺失'] },
  });
  const cleanup = createDomEnvironment(backend.api);
  t.after(cleanup);

  const mounted = mountInteractive(() => createElement(App), { runEffects: true });
  let roots = await flush(mounted);

  // Open project p1
  const projectCard = findVisible(roots, n => n.type === 'button' && String(n.props.className ?? '').includes('project-card'))[0];
  await projectCard.props.onClick();
  roots = await flush(mounted);

  // Verify sidebar shows ⚑ flag on 默认会话, unfinished issue count (1), document warning, and hides ended I-2 by default
  const sidebar = findVisible(roots, n => n.type === 'aside' && String(n.props.className ?? '').includes('workspace-sidebar'))[0];
  const sidebarText = textOfNode(sidebar);
  assert.match(sidebarText, /⚑/, 'Pending review shows ⚑ badge on chat session row');
  assert.match(sidebarText, /I-1/);
  assert.doesNotMatch(sidebarText, /已归档完成的历史任务/, 'Ended Issues are hidden by default');

  // Toggle 显示已结束 to reveal I-2, then toggle back
  findVisibleButton([sidebar], '显示已结束').props.onClick();
  roots = mounted.render();
  assert.match(textOfNode(findVisible(roots, n => n.type === 'aside')[0]), /已归档完成的历史任务/);
  findVisibleButton(roots, '显示已结束').props.onClick();
  roots = mounted.render();

  // Type a draft in 默认会话
  const defaultComposer = findVisible(roots, n => n.type === ReferenceEditor && n.props.label === '会话消息')[0];
  assert.ok(defaultComposer);
  defaultComposer.props.onChange('默认会话未发送草稿');
  roots = mounted.render();

  // Click ＋ 新建临时会话 -> creates 临时会话 1 and selects it
  await findVisibleButton(roots, '＋ 新建临时会话').props.onClick();
  roots = await flush(mounted);

  const saveChatCmd = backend.commands.find(cmd => cmd.type === 'save_session');
  assert.ok(saveChatCmd && saveChatCmd.type === 'save_session');
  assert.equal(saveChatCmd.session.kind, 'chat');
  assert.equal(saveChatCmd.session.name, '临时会话 1');

  const chat1Composer = findVisible(roots, n => n.type === ReferenceEditor && n.props.label === '会话消息')[0];
  assert.equal(chat1Composer.props.value, '', 'Newly created 临时会话 1 starts with an empty composer');
  chat1Composer.props.onChange('临时会话 1 的消息草稿');
  roots = mounted.render();

  // Switch back to 默认会话 -> draft preserved!
  const defaultChatBtn = findVisible(roots, n => n.type === 'button' && textOfNode(n).includes('默认会话'))[0];
  defaultChatBtn.props.onClick();
  roots = mounted.render();
  assert.equal(findVisible(roots, n => n.type === ReferenceEditor && n.props.label === '会话消息')[0].props.value, '默认会话未发送草稿');

  // Click unstarted I-1 in sidebar tree -> shows IssueSessionWorkspace with top context bar & unstarted draft composer
  const issue1TreeBtn = findVisible(roots, n => n.type === 'button' && Boolean(n.props['data-sidebar-issue-id'] === 'issue-1'))[0];
  assert.ok(issue1TreeBtn, 'Expected I-1 button in sidebar Issue tree');
  issue1TreeBtn.props.onClick();
  roots = await flush(mounted);

  const issueWorkspace = findVisible(roots, n => n.type === IssueSessionWorkspace)[0];
  assert.ok(issueWorkspace, 'Expected IssueSessionWorkspace in main area');
  const wsText = textOfNode(issueWorkspace);
  assert.match(wsText, /@I-1/);
  assert.match(wsText, /实现左侧任务树联动/);
  assert.match(wsText, /点击未启动的 Issue 右侧展示顶部上下文栏与空态输入框/);
  assert.ok(findVisible([issueWorkspace], n => n.type === ReferenceEditor && n.props.label === '会话消息')[0]);
});

test('Review Focus #5: IssueSessionWorkspace top bar inline 处理说明 guards unfinished children and empty reason while preserving unsent composer draft', async t => {
  const parentIssue = makeIssue({
    id: 'issue-1',
    number: 1,
    title: '重构会话主工作区',
    acceptance: '切换结束态时保留底部未发送草稿',
    status: 'open',
    priority: 'normal',
  });
  const childIssue = makeIssue({
    id: 'issue-2',
    number: 2,
    title: '补齐子项校验测试',
    parentId: 'issue-1',
    status: 'open',
    priority: 'normal',
  });
  const projectSummary: ProjectSummary = {
    id: 'p1',
    name: '验证项目',
    root: 'G:/projects/focus5',
    status: 'idle',
    mode: 'codex',
    updatedAt: '2026-12-31T08:00:00.000Z',
  };
  const backend = createMockBackend({
    projects: [projectSummary],
    selected: {
      project: projectSummary,
      sessions: [{
        id: 'chat-default', kind: 'chat', primaryIssueId: null, name: '默认会话',
        instructions: '', tools: ['get_project_context'], revision: 1, nativeThreadId: null,
        status: 'idle', createdAt: '2026-12-31T08:00:00.000Z', updatedAt: '2026-12-31T08:00:00.000Z',
      }],
      tasks: [],
      activities: [],
      managementRevision: 1,
    },
    itemsByProject: { p1: [parentIssue, childIssue] },
  });
  const cleanup = createDomEnvironment(backend.api);
  t.after(cleanup);

  const mounted = mountInteractive(() => createElement(App), { runEffects: true });
  let roots = await flush(mounted);

  // Open project and select I-1
  const projectCard = findVisible(roots, n => n.type === 'button' && String(n.props.className ?? '').includes('project-card'))[0];
  await projectCard.props.onClick();
  roots = await flush(mounted);

  const issue1Btn = findVisible(roots, n => n.type === 'button' && n.props['data-sidebar-issue-id'] === 'issue-1')[0];
  issue1Btn.props.onClick();
  roots = await flush(mounted);

  // 1. Type unsent draft "帮我先查日志" into I-1's bottom composer
  const getComposer = () => findVisible(roots, n => n.type === ReferenceEditor && n.props.label === '会话消息')[0];
  getComposer().props.onChange('帮我先查日志');
  roots = mounted.render();
  assert.equal(getComposer().props.value, '帮我先查日志');

  // 2. Switching between open -> doing saves immediately without opening inline reason popover
  const getStatusSelect = () => findVisible(roots, n => n.type === 'select' && n.props['aria-label'] === 'Issue 状态')[0];
  await getStatusSelect().props.onChange({ target: { value: 'doing' } });
  roots = await flush(mounted);
  assert.equal(backend.getItems('p1').find(i => i.id === 'issue-1')?.status, 'doing');
  assert.equal(getComposer().props.value, '帮我先查日志', 'Immediate status change preserves composer draft');

  // 3. Switch top bar status dropdown to done (已完成) -> opens inline 处理说明 popover
  await getStatusSelect().props.onChange({ target: { value: 'done' } });
  roots = await flush(mounted);

  const getReasonInput = () => findVisible(roots, n => n.type === 'input' && n.props['aria-label'] === '处理说明')[0];
  assert.ok(getReasonInput(), 'Expected inline 处理说明 input in top bar when switching to done');
  assert.equal(getComposer().props.value, '帮我先查日志');

  // 4. Attempt to submit while child I-2 is still open -> error alert shown, draft "帮我先查日志" preserved!
  const getReasonForm = () => findVisible(roots, n => n.type === 'form' && String(n.props.className ?? '').includes('issue-reason-popover'))[0];
  assert.ok(getReasonForm(), 'Expected inline reason form');
  getReasonInput().props.onChange({ target: { value: '尝试提前关闭父项' } });
  roots = await flush(mounted);
  await getReasonForm().props.onSubmit({ preventDefault() {} });
  roots = await flush(mounted);

  const alertsWithUnfinishedChild = findVisible(roots, n => n.props?.role === 'alert').map(textOfNode).join(' ');
  assert.match(alertsWithUnfinishedChild, /未完成子项|I-2/, 'Shows unfinished child Issue error');
  assert.equal(backend.getItems('p1').find(i => i.id === 'issue-1')?.status, 'doing', 'I-1 remains doing');
  assert.equal(getComposer().props.value, '帮我先查日志', 'Composer draft preserved after unfinished child error');

  // 5. Mark child I-2 done in backend, reload, then test empty reason error -> draft still preserved!
  backend.getItems('p1').find(i => i.id === 'issue-2')!.status = 'done';
  getReasonInput().props.onChange({ target: { value: '   ' } });
  roots = await flush(mounted);
  await getReasonForm().props.onSubmit({ preventDefault() {} });
  roots = await flush(mounted);

  const alertsWithEmptyReason = findVisible(roots, n => n.props?.role === 'alert').map(textOfNode).join(' ');
  assert.match(alertsWithEmptyReason, /说明/, 'Shows empty reason validation error');
  assert.equal(backend.getItems('p1').find(i => i.id === 'issue-1')?.status, 'doing');
  assert.equal(getComposer().props.value, '帮我先查日志', 'Composer draft preserved after empty reason error');

  // 6. Fill valid reason now that I-2 is done -> submits and closes popover while preserving draft "帮我先查日志"!
  getReasonInput().props.onChange({ target: { value: '全部子项与日志核验通过' } });
  roots = await flush(mounted);
  await getReasonForm().props.onSubmit({ preventDefault() {} });
  roots = await flush(mounted);

  assert.equal(backend.getItems('p1').find(i => i.id === 'issue-1')?.status, 'done');
  assert.equal(findVisible(roots, n => n.type === 'input' && n.props['aria-label'] === '处理说明').length, 0, 'Inline reason popover closes on success');
  assert.equal(getComposer().props.value, '帮我先查日志', 'Composer draft remains intact after top bar status completion');

  // 7. Reopen from done via top bar 重新打开 button -> opens inline 处理说明 popover and preserves composer draft
  findVisibleButton(roots, '重新打开').props.onClick();
  roots = await flush(mounted);
  assert.ok(getReasonInput(), 'Expected inline 处理说明 input when reopening from done');
  getReasonInput().props.onChange({ target: { value: '补充回归用例重新打开' } });
  roots = await flush(mounted);
  await getReasonForm().props.onSubmit({ preventDefault() {} });
  roots = await flush(mounted);
  assert.equal(backend.getItems('p1').find(i => i.id === 'issue-1')?.status, 'open');
  assert.equal(getComposer().props.value, '帮我先查日志', 'Composer draft remains intact after reopening');

  // 8. Expand 详情与讨论 split drawer -> shows shared 3-state 负责人 and preserves composer draft
  findVisibleButton(roots, '详情与讨论').props.onClick();
  roots = mounted.render();
  const detailOwner = findVisible(roots, n => n.type === 'select' && n.props['aria-label'] === '负责人')[0];
  assert.ok(detailOwner, 'Expected 详情与讨论 drawer to render shared IssueDetailPanel');
  assert.deepEqual(findVisible([detailOwner], n => n.type === 'option').map(o => textOfNode(o).trim()), ['未分配', '我', 'Agent']);
  assert.equal(getComposer().props.value, '帮我先查日志', 'Expanding 详情与讨论 preserves composer draft');
});

test('Issue 总表 renders 3-state owner filter and 进入执行会话 switches back to IssueSessionWorkspace preserving draft', async t => {
  const issue1 = makeIssue({
    id: 'issue-1',
    number: 1,
    title: '支持总表跳转执行会话',
    acceptance: '点击进入执行会话切回该 Issue 的执行工作视图',
    status: 'open',
    ownerId: 'agent',
  });
  const projectSummary: ProjectSummary = {
    id: 'p1',
    name: '总表联动项目',
    root: 'G:/projects/table',
    status: 'idle',
    mode: 'codex',
    updatedAt: '2026-12-31T08:00:00.000Z',
  };
  const backend = createMockBackend({
    projects: [projectSummary],
    selected: {
      project: projectSummary,
      sessions: [
        {
          id: 'chat-default', kind: 'chat', primaryIssueId: null, name: '默认会话',
          instructions: '', tools: ['get_project_context'], revision: 1, nativeThreadId: null,
          status: 'idle', createdAt: '2026-12-31T08:00:00.000Z', updatedAt: '2026-12-31T08:00:00.000Z',
        },
        {
          id: 'chat-followup', kind: 'chat', primaryIssueId: null, name: '临时会话 1',
          instructions: '', tools: ['get_project_context'], revision: 1, nativeThreadId: null,
          status: 'idle', createdAt: '2026-12-31T08:05:00.000Z', updatedAt: '2026-12-31T08:05:00.000Z',
        },
      ],
      tasks: [],
      activities: [],
      managementRevision: 1,
    },
    itemsByProject: { p1: [issue1] },
    detailsByItemId: {
      'issue-1': {
        backlinks: [{
          kind: 'issue',
          itemId: 'issue-1',
          title: '临时会话 1',
          sessionId: 'chat-followup',
          messageId: 'msg-ref-1',
        }],
      },
    },
  });
  const cleanup = createDomEnvironment(backend.api);
  t.after(cleanup);

  const mounted = mountInteractive(() => createElement(App), { runEffects: true });
  let roots = await flush(mounted);

  const projectCard = findVisible(roots, n => n.type === 'button' && String(n.props.className ?? '').includes('project-card'))[0];
  await projectCard.props.onClick();
  roots = await flush(mounted);

  // Click 📋 Issue 总表 in ProjectSidebarNav
  findVisibleButton(roots, '📋 Issue 总表').props.onClick();
  roots = await flush(mounted);

  const table = findVisible(roots, n => n.type === 'table' && n.props['aria-label'] === 'Issue 列表')[0];
  assert.ok(table, 'Expected full Issue tree table when 📋 Issue 总表 is selected');

  // Verify owner filter dropdown has fixed 3-state choices (全部负责人 / 未分配 / 我 / Agent)
  const ownerFilter = findVisible(roots, n => n.type === 'select' && n.props['aria-label'] === '筛选 Issue 负责人')[0];
  assert.ok(ownerFilter);
  const ownerOptions = findVisible([ownerFilter], n => n.type === 'option').map(o => textOfNode(o).trim());
  assert.deepEqual(ownerOptions, ['全部负责人', '未分配', '我', 'Agent']);

  // Click I-1 row in Issue table to open detail pane
  const row = findVisible([table], n => n.type === 'tr' && n.props['data-issue-row'] === 'issue-1')[0];
  assert.ok(row);
  row.props.onClick();
  roots = await flush(mounted);

  // Verify detail pane owner dropdown also has fixed 3-state choices (未分配 / 我 / Agent) and no retired 交给节点
  const detailOwner = findVisible(roots, n => n.type === 'select' && n.props['aria-label'] === '负责人')[0];
  assert.ok(detailOwner);
  assert.deepEqual(findVisible([detailOwner], n => n.type === 'option').map(o => textOfNode(o).trim()), ['未分配', '我', 'Agent']);
  assert.equal(findVisible(roots, n => n.type === 'select' && n.props['aria-label'] === '交给节点').length, 0);

  // Click session message backlink -> jumps directly to 临时会话 1
  findVisibleButton(roots, '临时会话 1 · 会话消息').props.onClick();
  roots = await flush(mounted);
  const activeChatNav = findVisible(roots, n => n.type === 'button' && n.props['data-sidebar-session-id'] === 'chat-followup')[0];
  assert.equal(activeChatNav.props['aria-current'], 'page', 'Clicking session message backlink jumps to target chat session');

  // Return to 📋 Issue 总表 -> click 进入执行会话 -> switches straight to I-1's IssueSessionWorkspace
  findVisibleButton(roots, '📋 Issue 总表').props.onClick();
  roots = await flush(mounted);
  findVisibleButton(roots, '进入执行会话').props.onClick();
  roots = await flush(mounted);

  const issueWorkspace = findVisible(roots, n => n.type === IssueSessionWorkspace)[0];
  assert.ok(issueWorkspace, 'Clicking 进入执行会话 switches to IssueSessionWorkspace');
  assert.match(textOfNode(issueWorkspace), /@I-1/);
  assert.match(textOfNode(issueWorkspace), /支持总表跳转执行会话/);
});

test('ComfyUI project pins 🎨 ComfyUI 画布 at top of ProjectSidebarNav and defaults to ComfyWorkspace, while project menu supports 重命名项目, 重置全部会话, and 删除项目', async t => {
  const comfySummary: ProjectSummary = {
    id: 'p-comfy',
    name: 'Comfy 生图工作台',
    root: 'G:/projects/comfy',
    status: 'idle',
    mode: 'codex',
    template: 'comfyui',
    updatedAt: '2026-12-31T08:00:00.000Z',
  };
  const backend = createMockBackend({ projects: [comfySummary] });
  const cleanup = createDomEnvironment(backend.api);
  t.after(cleanup);

  const mounted = mountInteractive(() => createElement(App), { runEffects: true });
  let roots = await flush(mounted);

  const projectCard = findVisible(roots, n => n.type === 'button' && String(n.props.className ?? '').includes('project-card'))[0];
  await projectCard.props.onClick();
  roots = await flush(mounted);

  const comfyEntry = findVisibleButton(roots, '🎨 ComfyUI 画布');
  assert.equal(comfyEntry.props['aria-current'], 'page', 'ComfyUI project defaults to 🎨 ComfyUI 画布');
  assert.equal(findVisible(roots, n => n.type === ComfyWorkspace).length, 1, 'ComfyWorkspace renders by default');

  // Open project operations menu from ProjectSidebarNav and confirm 重置全部会话 requires confirmation dialog
  const moreBtn = findVisible(roots, n => n.type === 'button' && String(n.props['aria-label'] ?? '').startsWith('更多项目操作'))[0];
  assert.ok(moreBtn);
  moreBtn.props.onClick({
    type: 'click',
    preventDefault() {},
    currentTarget: {
      focus() {},
      getBoundingClientRect: () => ({ left: 0, right: 100, top: 0, bottom: 30 }),
      matches: () => true,
      contains: () => false,
    },
  });
  roots = mounted.render();

  const menu = findVisible(roots, n => n.props?.id === 'project-operations-menu')[0];
  assert.ok(menu, 'Expected #project-operations-menu');
  const menuText = textOfNode(menu);
  assert.match(menuText, /重命名项目/);
  assert.match(menuText, /重置全部会话/);
  assert.match(menuText, /删除项目/);

  findVisibleButton([menu], '重置全部会话').props.onClick();
  roots = mounted.render();
  assert.equal(backend.commands.some(c => c.type === 'reset_sessions'), false, 'Must not dispatch reset_sessions before confirmation');

  const resetDialog = findVisible(roots, n => n.type === 'dialog')[0];
  assert.ok(resetDialog, 'Expected reset_sessions confirmation dialog');
  const resetForm = findVisible([resetDialog], n => n.type === 'form')[0];
  await resetForm.props.onSubmit({ preventDefault() {} });
  roots = await flush(mounted);

  assert.ok(backend.commands.some(c => c.type === 'reset_sessions' && c.projectId === 'p-comfy' && c.confirmed === true));

  // Static render check for ProjectWorkspace standalone export compatibility
  const staticHtml = renderToStaticMarkup(createElement(ProjectWorkspace, {
    snapshot: {
      project: { id: 'p-static', name: '静态检查', root: 'G:/static', status: 'idle', mode: 'codex', updatedAt: '' },
      sessions: [{
        id: 'chat-1', kind: 'chat', primaryIssueId: null, name: '默认会话', instructions: '',
        tools: ['get_project_context'], revision: 1, nativeThreadId: null, status: 'idle', createdAt: '', updatedAt: '',
      }],
      tasks: [],
      activities: [],
    },
    runtime: null,
    execute: async () => null,
    busy: false,
    error: null,
    onError() {},
  }));
  assert.match(staticHtml, /默认会话/);
});

test('IssueSessionWorkspace guards unsaved detail/comment/status-reason edits on intra-project navigation and isolates commentDraft per Issue', async t => {
  const issue1 = makeIssue({ id: 'issue-1', number: 1, title: '第一项任务', status: 'open' });
  const issue2 = makeIssue({ id: 'issue-2', number: 2, title: '第二项任务', status: 'open' });
  const projectSummary: ProjectSummary = {
    id: 'p1',
    name: '隔离与离开守卫项目',
    root: 'G:/projects/guard',
    status: 'idle',
    mode: 'codex',
    updatedAt: '2026-12-31T08:00:00.000Z',
  };
  const backend = createMockBackend({
    projects: [projectSummary],
    selected: {
      project: projectSummary,
      sessions: [{
        id: 'chat-default', kind: 'chat', primaryIssueId: null, name: '默认会话',
        instructions: '', tools: ['get_project_context'], revision: 1, nativeThreadId: null,
        status: 'idle', createdAt: '2026-12-31T08:00:00.000Z', updatedAt: '2026-12-31T08:00:00.000Z',
      }],
      tasks: [],
      activities: [],
      managementRevision: 1,
    },
    itemsByProject: { p1: [issue1, issue2] },
  });
  const cleanup = createDomEnvironment(backend.api);
  t.after(cleanup);

  let confirmResult = false;
  let confirmCalls = 0;
  (globalThis as any).window.confirm = () => {
    confirmCalls++;
    return confirmResult;
  };

  const mounted = mountInteractive(() => createElement(App), { runEffects: true });
  let roots = await flush(mounted);

  const projectCard = findVisible(roots, n => n.type === 'button' && String(n.props.className ?? '').includes('project-card'))[0];
  await projectCard.props.onClick();
  roots = await flush(mounted);

  // Navigate to I-1 and open 详情与讨论
  findVisible(roots, n => n.type === 'button' && n.props['data-sidebar-issue-id'] === 'issue-1')[0].props.onClick();
  roots = await flush(mounted);
  findVisibleButton(roots, '详情与讨论').props.onClick();
  roots = await flush(mounted);

  // Type an unsaved comment and edit title on I-1
  const getCommentEditor = () => findVisible(roots, n => n.type === ReferenceEditor && n.props.label === 'Issue 评论')[0];
  const getTitleInput = () => findVisible(roots, n => n.type === 'input' && n.props['aria-label'] === '工作项标题')[0];
  getCommentEditor().props.onChange('I-1 未保存的评论草稿');
  getTitleInput().props.onChange({ target: { value: '第一项任务（未保存修改）' } });
  roots = await flush(mounted);

  // Declining confirmation blocks switching to I-2, 默认会话, or 📋 Issue 总表
  confirmResult = false;
  confirmCalls = 0;
  findVisible(roots, n => n.type === 'button' && n.props['data-sidebar-issue-id'] === 'issue-2')[0].props.onClick();
  roots = await flush(mounted);
  assert.equal(confirmCalls, 1, 'Expected leave confirmation when switching I-1 -> I-2 with unsaved Issue edits');
  assert.equal(
    findVisible(roots, n => n.type === 'button' && n.props['data-sidebar-issue-id'] === 'issue-1')[0].props['aria-current'],
    'page',
    'Route remains on I-1 when confirmation is declined',
  );
  assert.equal(getCommentEditor().props.value, 'I-1 未保存的评论草稿');
  assert.equal(getTitleInput().props.value, '第一项任务（未保存修改）');

  findVisible(roots, n => n.type === 'button' && n.props['data-sidebar-session-id'] === 'chat-default')[0].props.onClick();
  roots = await flush(mounted);
  assert.equal(confirmCalls, 2, 'Expected leave confirmation when switching I-1 -> chat session');
  assert.equal(getCommentEditor().props.value, 'I-1 未保存的评论草稿');

  // Accepting confirmation allows switching to I-2 and DOES NOT leak I-1's commentDraft into I-2
  confirmResult = true;
  findVisible(roots, n => n.type === 'button' && n.props['data-sidebar-issue-id'] === 'issue-2')[0].props.onClick();
  roots = await flush(mounted);
  assert.equal(
    findVisible(roots, n => n.type === 'button' && n.props['data-sidebar-issue-id'] === 'issue-2')[0].props['aria-current'],
    'page',
    'Route switches to I-2 when confirmation is accepted',
  );
  // Ensure 详情与讨论 is open on I-2 and verify Issue 评论 is empty
  const i2CommentEditors = findVisible(roots, n => n.type === ReferenceEditor && n.props.label === 'Issue 评论');
  if (i2CommentEditors.length === 0) {
    findVisibleButton(roots, '详情与讨论').props.onClick();
    roots = await flush(mounted);
  }
  assert.equal(getCommentEditor().props.value, '', 'I-1 commentDraft must never leak into I-2');
  assert.equal(getTitleInput().props.value, '第二项任务');

  // Top-bar status reason on I-2 also triggers the leave guard when navigating away
  const getStatusSelect = () => findVisible(roots, n => n.type === 'select' && n.props['aria-label'] === 'Issue 状态')[0];
  await getStatusSelect().props.onChange({ target: { value: 'done' } });
  roots = await flush(mounted);
  const getTopBarReason = () => findVisible(roots, n => n.props?.className === 'issue-reason-popover')
    .flatMap(form => findVisible([form], c => c.type === 'input' && c.props['aria-label'] === '处理说明'))[0];
  getTopBarReason().props.onChange({ target: { value: '尚未提交的完成说明' } });
  roots = await flush(mounted);

  confirmResult = false;
  confirmCalls = 0;
  findVisibleButton(roots, '📋 Issue 总表').props.onClick();
  roots = await flush(mounted);
  assert.equal(confirmCalls, 1, 'Expected leave confirmation when top-bar status reason is unsaved');
  assert.equal(getTopBarReason().props.value, '尚未提交的完成说明');

  // In-flight top-bar save (busy() === true) blocks mixcat:before-project-navigation even when window.confirm returns true
  confirmResult = true;
  let releaseSave!: () => void;
  const origCommand = backend.api.command.bind(backend.api);
  backend.api.command = async envelope => {
    if (envelope.command.type === 'update_project_item') {
      await new Promise<void>(resolve => { releaseSave = resolve; });
    }
    return origCommand(envelope);
  };
  const getReasonForm = () => findVisible(roots, n => n.props?.className === 'issue-reason-popover')[0];
  const pendingSave = getReasonForm().props.onSubmit({ preventDefault() {} });
  const allowedWhileSaving = (globalThis as any).window.dispatchEvent({ type: 'mixcat:before-project-navigation' });
  assert.equal(allowedWhileSaving, false, 'before-project-navigation is prevented while IssueSessionWorkspace save is in flight');
  releaseSave();
  await pendingSave;
  await flush(mounted);
});

test('Right-click context menu on project card closes on pointerdown or project open without leaving ProjectWorkspace obscured', async t => {
  const projectSummary: ProjectSummary = {
    id: 'p1',
    name: '右键菜单项目',
    root: 'G:/projects/context-menu',
    status: 'idle',
    mode: 'codex',
    updatedAt: '2026-12-31T08:00:00.000Z',
  };
  const backend = createMockBackend({ projects: [projectSummary] });
  const cleanup = createDomEnvironment(backend.api);
  t.after(cleanup);

  const mounted = mountInteractive(() => createElement(App), { runEffects: true });
  let roots = await flush(mounted);

  const cardElement = {
    focus() {},
    getBoundingClientRect: () => ({ left: 10, right: 210, top: 10, bottom: 130 }),
    matches: (selector: string) => selector === '.project-card',
    contains: (target: any) => target === cardElement,
  };

  // 1. Right-click on .project-card opens #project-operations-menu
  const getProjectCard = () => findVisible(roots, n => n.type === 'button' && String(n.props.className ?? '').includes('project-card'))[0];
  getProjectCard().props.onContextMenu({
    type: 'contextmenu',
    clientX: 40,
    clientY: 50,
    preventDefault() {},
    currentTarget: cardElement,
  });
  roots = mounted.render();
  const menuNode = findVisible(roots, n => n.props?.id === 'project-operations-menu')[0];
  assert.ok(menuNode, 'Expected #project-operations-menu after right-click');
  // Populate host ref so document pointerdown effect attaches when projectMenu updates
  menuNode.props.ref.current = {
    contains: () => false,
    querySelector: () => null,
  };
  getProjectCard().props.onContextMenu({
    type: 'contextmenu',
    clientX: 42,
    clientY: 52,
    preventDefault() {},
    currentTarget: cardElement,
  });
  roots = await flush(mounted);

  // 2. Pointerdown on .project-card (not .project-card-more / .project-sidebar-more) closes the context menu
  (globalThis as any).document.dispatchEvent({ type: 'pointerdown', target: cardElement });
  roots = await flush(mounted);
  assert.equal(findVisible(roots, n => n.props?.id === 'project-operations-menu').length, 0, 'Pointerdown on project card dismisses right-click menu');

  // 2b. Contrast: pointerdown on .project-card-more preserves menu so its click toggle handles closing
  const moreElement = {
    focus() {},
    getBoundingClientRect: () => ({ left: 180, right: 204, top: 14, bottom: 38 }),
    matches: (selector: string) => selector.includes('.project-card-more'),
    contains: (target: any) => target === moreElement,
  };
  const getCardMoreBtn = () => findVisible(roots, n => n.type === 'button' && String(n.props.className ?? '').includes('project-card-more'))[0];
  getCardMoreBtn().props.onClick({
    type: 'click',
    preventDefault() {},
    currentTarget: moreElement,
  });
  roots = await flush(mounted);
  assert.equal(findVisible(roots, n => n.props?.id === 'project-operations-menu').length, 1);
  (globalThis as any).document.dispatchEvent({ type: 'pointerdown', target: moreElement });
  roots = await flush(mounted);
  assert.equal(findVisible(roots, n => n.props?.id === 'project-operations-menu').length, 1, 'Toggle button pointerdown is exempted so click can toggle');
  getCardMoreBtn().props.onClick({
    type: 'click',
    preventDefault() {},
    currentTarget: moreElement,
  });
  roots = await flush(mounted);
  assert.equal(findVisible(roots, n => n.props?.id === 'project-operations-menu').length, 0, 'Second click on toggle button closes menu');

  // 3. Re-open via keyboard Shift+F10 (no pointerdown before Enter/click), then activate project card -> closes menu and leaves ProjectWorkspace unobscured
  getProjectCard().props.onContextMenu({
    type: 'keydown',
    preventDefault() {},
    currentTarget: cardElement,
  });
  roots = await flush(mounted);
  assert.equal(findVisible(roots, n => n.props?.id === 'project-operations-menu').length, 1);

  await getProjectCard().props.onClick();
  roots = await flush(mounted);

  assert.equal(findVisible(roots, n => n.props?.id === 'project-operations-menu').length, 0, 'Opening a project clears #project-operations-menu');
  const workspace = findVisible(roots, n => n.type === ProjectWorkspace)[0];
  assert.ok(workspace);
  assert.equal(workspace.props.obscured, false, 'ProjectWorkspace must not remain obscured after opening project');
});

test('ComfyUI 重置全部会话 forwards prepareReset to ComfyWorkspace so comfy-assistant unsent draft and dirty state reset cleanly', async t => {
  const comfySummary: ProjectSummary = {
    id: 'p-comfy',
    name: 'Comfy 重置草稿测试',
    root: 'G:/projects/comfy-reset',
    status: 'idle',
    mode: 'codex',
    template: 'comfyui',
    updatedAt: '2026-12-31T08:00:00.000Z',
  };
  const unsavedCalls: [string, boolean][] = [];
  const backend = createMockBackend({ projects: [comfySummary] });
  backend.api.setUnsaved = async (projectId, unsaved) => {
    unsavedCalls.push([projectId, unsaved]);
  };
  const cleanup = createDomEnvironment(backend.api);
  t.after(cleanup);

  const mounted = mountInteractive(() => createElement(App), { runEffects: true });
  let roots = await flush(mounted);

  const projectCard = findVisible(roots, n => n.type === 'button' && String(n.props.className ?? '').includes('project-card'))[0];
  await projectCard.props.onClick();
  roots = await flush(mounted);

  // Type an unsent draft into comfy-assistant's composer inside ComfyWorkspace
  const comfyNode = () => findVisible(roots, n => n.type === ComfyWorkspace)[0];
  const getComfyComposer = () => findVisible([comfyNode()], n => n.type === ReferenceEditor && n.props.label === '会话消息')[0];
  assert.ok(getComfyComposer(), 'Expected comfy-assistant composer inside ComfyWorkspace');
  getComfyComposer().props.onChange('Comfy 助手未发送草稿');
  roots = await flush(mounted);
  assert.equal(getComfyComposer().props.value, 'Comfy 助手未发送草稿');
  assert.deepEqual(unsavedCalls.at(-1), ['p-comfy', true]);

  // Open project operations menu -> 重置全部会话 -> confirm
  const moreBtn = findVisible(roots, n => n.type === 'button' && String(n.props['aria-label'] ?? '').startsWith('更多项目操作'))[0];
  moreBtn.props.onClick({
    type: 'click',
    preventDefault() {},
    currentTarget: {
      focus() {},
      getBoundingClientRect: () => ({ left: 0, right: 100, top: 0, bottom: 30 }),
      matches: (sel: string) => sel.includes('.project-sidebar-more'),
      contains: () => false,
    },
  });
  roots = await flush(mounted);

  const menu = findVisible(roots, n => n.props?.id === 'project-operations-menu')[0];
  findVisibleButton([menu], '重置全部会话').props.onClick();
  roots = await flush(mounted);

  const resetDialog = findVisible(roots, n => n.type === 'dialog')[0];
  const resetForm = findVisible([resetDialog], n => n.type === 'form')[0];
  await resetForm.props.onSubmit({ preventDefault() {} });
  roots = await flush(mounted);

  assert.equal(getComfyComposer().props.value, '', 'reset_sessions clears comfy-assistant unsent draft');
  assert.deepEqual(unsavedCalls.at(-1), ['p-comfy', false], 'comfyDirty resets to false after reset_sessions');
});

test('Reference links, execution backlinks, and 进入执行会话 prompt window.confirm at most once without synchronous double-leave', async t => {
  const issue1 = makeIssue({ id: 'issue-1', number: 1, title: '第一项任务', status: 'open' });
  const issue2 = makeIssue({ id: 'issue-2', number: 2, title: '第二项任务', status: 'open' });
  const projectSummary: ProjectSummary = {
    id: 'p1',
    name: '单次确认守卫项目',
    root: 'G:/projects/single-confirm',
    status: 'idle',
    mode: 'codex',
    updatedAt: '2026-12-31T08:00:00.000Z',
  };
  const backend = createMockBackend({
    projects: [projectSummary],
    selected: {
      project: projectSummary,
      sessions: [
        {
          id: 'chat-default', kind: 'chat', primaryIssueId: null, name: '默认会话',
          instructions: '', tools: ['get_project_context'], revision: 1, nativeThreadId: null,
          status: 'idle', createdAt: '2026-12-31T08:00:00.000Z', updatedAt: '2026-12-31T08:00:00.000Z',
        },
        {
          id: 'chat-followup', kind: 'chat', primaryIssueId: null, name: '临时会话 1',
          instructions: '', tools: ['get_project_context'], revision: 1, nativeThreadId: null,
          status: 'idle', createdAt: '2026-12-31T08:05:00.000Z', updatedAt: '2026-12-31T08:05:00.000Z',
        },
      ],
      tasks: [],
      activities: [],
      managementRevision: 1,
    },
    itemsByProject: { p1: [issue1, issue2] },
    detailsByItemId: {
      'issue-1': {
        references: [{ projectId: 'p1', kind: 'issue', id: 'issue-2' }],
        backlinks: [{
          kind: 'issue',
          itemId: 'issue-1',
          title: '临时会话 1',
          sessionId: 'chat-followup',
          messageId: 'msg-ref-1',
        }],
      },
    },
  });
  const cleanup = createDomEnvironment(backend.api);
  t.after(cleanup);

  const mounted = mountInteractive(() => createElement(App), { runEffects: true });
  let roots = await flush(mounted);

  const projectCard = findVisible(roots, n => n.type === 'button' && String(n.props.className ?? '').includes('project-card'))[0];
  await projectCard.props.onClick();
  roots = await flush(mounted);

  // Open I-1 IssueSessionWorkspace and expand 详情与讨论
  findVisible(roots, n => n.type === 'button' && n.props['data-sidebar-issue-id'] === 'issue-1')[0].props.onClick();
  roots = await flush(mounted);
  findVisibleButton(roots, '详情与讨论').props.onClick();
  roots = await flush(mounted);

  const getCommentEditor = () => findVisible(roots, n => n.type === ReferenceEditor && n.props.label === 'Issue 评论')[0];
  const getTitleInput = () => findVisible(roots, n => n.type === 'input' && n.props['aria-label'] === '工作项标题')[0];
  getCommentEditor().props.onChange('I-1 未保存评论');
  getTitleInput().props.onChange({ target: { value: '第一项任务（草稿）' } });
  roots = await flush(mounted);

  // 1. Cancel on @ reference link -> prompts exactly once, stays on I-1, preserves draft
  let confirmCount = 0;
  (globalThis as any).window.confirm = () => {
    confirmCount++;
    return false;
  };
  await findVisibleButton(roots, 'I-2 第二项任务').props.onClick({
    currentTarget: { textContent: 'I-2 第二项任务', isConnected: true, closest: () => null },
  });
  roots = await flush(mounted);
  assert.equal(confirmCount, 1, 'Cancelling @ reference jump prompts window.confirm once');
  assert.equal(
    findVisible(roots, n => n.type === 'button' && n.props['data-sidebar-issue-id'] === 'issue-1')[0].props['aria-current'],
    'page',
  );
  assert.equal(getCommentEditor().props.value, 'I-1 未保存评论');
  assert.equal(getTitleInput().props.value, '第一项任务（草稿）');

  // 2. Cancel on cross-session execution backlink -> prompts exactly once, stays on I-1, preserves draft
  confirmCount = 0;
  findVisibleButton(roots, '临时会话 1 · 会话消息').props.onClick();
  roots = await flush(mounted);
  assert.equal(confirmCount, 1, 'Cancelling session backlink jump prompts window.confirm once');
  assert.equal(getCommentEditor().props.value, 'I-1 未保存评论');
  assert.equal(getTitleInput().props.value, '第一项任务（草稿）');

  // 3. Accept on @ reference link (only 1st confirm returns true; any 2nd prompt would return false!) -> transitions cleanly with confirmCount === 1
  confirmCount = 0;
  (globalThis as any).window.confirm = () => {
    confirmCount++;
    return confirmCount === 1;
  };
  await findVisibleButton(roots, 'I-2 第二项任务').props.onClick({
    currentTarget: { textContent: 'I-2 第二项任务', isConnected: true, closest: () => null },
  });
  roots = await flush(mounted);
  assert.equal(confirmCount, 1, '@ reference jump must prompt window.confirm at most once');
  assert.equal(findVisibleButton(roots, '📋 Issue 总表').props['aria-current'], 'page', 'Transitions to Issue 总表');
  assert.equal(getTitleInput().props.value, '第二项任务');

  // 4. Edit I-2 in Issue 总表, then click 进入执行会话 -> prompts window.confirm at most once and transitions to I-2 IssueSessionWorkspace
  getTitleInput().props.onChange({ target: { value: '第二项任务（总表未保存草稿）' } });
  roots = await flush(mounted);
  confirmCount = 0;
  findVisibleButton(roots, '进入执行会话').props.onClick();
  roots = await flush(mounted);
  assert.equal(confirmCount, 1, '进入执行会话 must prompt window.confirm at most once');
  assert.equal(
    findVisible(roots, n => n.type === 'button' && n.props['data-sidebar-issue-id'] === 'issue-2')[0].props['aria-current'],
    'page',
    'Transitions to I-2 IssueSessionWorkspace',
  );

  // 5. Return to I-1 IssueSessionWorkspace, open 详情与讨论, type commentDraft, and accept execution backlink jump -> confirmCount === 1
  findVisible(roots, n => n.type === 'button' && n.props['data-sidebar-issue-id'] === 'issue-1')[0].props.onClick();
  roots = await flush(mounted);
  if (findVisible(roots, n => n.type === ReferenceEditor && n.props.label === 'Issue 评论').length === 0) {
    findVisibleButton(roots, '详情与讨论').props.onClick();
    roots = await flush(mounted);
  }
  getCommentEditor().props.onChange('I-1 第二次未保存评论');
  roots = await flush(mounted);
  confirmCount = 0;
  findVisibleButton(roots, '临时会话 1 · 会话消息').props.onClick();
  roots = await flush(mounted);
  assert.equal(confirmCount, 1, 'Execution backlink jump must prompt window.confirm at most once');
  assert.equal(
    findVisible(roots, n => n.type === 'button' && n.props['data-sidebar-session-id'] === 'chat-followup')[0].props['aria-current'],
    'page',
    'Transitions cleanly to 临时会话 1',
  );
});

test('Cross-session 回到会话 (onSelectSession) navigates across chat, issue, and comfy views from both chat and issue views while preserving same-Issue lazy materialization', async t => {
  const issue1 = makeIssue({ id: 'issue-1', number: 1, title: '跨会话跳转一', status: 'open' });
  const issue2 = makeIssue({ id: 'issue-2', number: 2, title: '跨会话跳转二', status: 'open' });
  const issue3 = makeIssue({ id: 'issue-3', number: 3, title: '未启动草稿项', status: 'open' });
  const projectSummary: ProjectSummary = {
    id: 'p-cross',
    name: '跨会话导航项目',
    root: 'G:/projects/cross-nav',
    status: 'idle',
    mode: 'codex',
    template: 'comfyui',
    updatedAt: '2026-12-31T08:00:00.000Z',
  };
  const backend = createMockBackend({
    projects: [projectSummary],
    selected: {
      project: projectSummary,
      sessions: [
        {
          id: 'comfy-assistant', kind: 'comfy', primaryIssueId: null, name: 'ComfyUI 助手',
          instructions: '', tools: ['get_project_context'], revision: 1, nativeThreadId: null,
          status: 'idle', createdAt: '2026-12-31T08:00:00.000Z', updatedAt: '2026-12-31T08:00:00.000Z',
        },
        {
          id: 'chat-default', kind: 'chat', primaryIssueId: null, name: '默认会话',
          instructions: '', tools: ['get_project_context'], revision: 1, nativeThreadId: null,
          status: 'idle', createdAt: '2026-12-31T08:01:00.000Z', updatedAt: '2026-12-31T08:01:00.000Z',
        },
        {
          id: 'chat-2', kind: 'chat', primaryIssueId: null, name: '临时会话 1',
          instructions: '', tools: ['get_project_context'], revision: 1, nativeThreadId: null,
          status: 'idle', createdAt: '2026-12-31T08:02:00.000Z', updatedAt: '2026-12-31T08:02:00.000Z',
        },
        {
          id: 'issue-s1', kind: 'issue', primaryIssueId: 'issue-1', name: 'I-1 跨会话跳转一',
          instructions: '', tools: ['get_project_context'], revision: 1, nativeThreadId: null,
          status: 'idle', createdAt: '2026-12-31T08:03:00.000Z', updatedAt: '2026-12-31T08:03:00.000Z',
        },
        {
          id: 'issue-s2', kind: 'issue', primaryIssueId: 'issue-2', name: 'I-2 跨会话跳转二',
          instructions: '', tools: ['get_project_context'], revision: 1, nativeThreadId: null,
          status: 'idle', createdAt: '2026-12-31T08:04:00.000Z', updatedAt: '2026-12-31T08:04:00.000Z',
        },
      ],
      tasks: [],
      activities: [],
      conversation: [
        { id: 'c-comfy', seq: 1, sessionId: 'comfy-assistant', taskId: null, nativeThreadId: null, turnId: null, itemId: null, direction: 'output', source: null, text: '生图工作流输出', content: { type: 'agentMessage', text: '生图工作流输出' }, createdAt: '2026-12-31T08:00:10.000Z' },
        { id: 'c-chat2', seq: 2, sessionId: 'chat-2', taskId: null, nativeThreadId: null, turnId: null, itemId: null, direction: 'output', source: null, text: '临时会话讨论', content: { type: 'agentMessage', text: '临时会话讨论' }, createdAt: '2026-12-31T08:02:10.000Z' },
        { id: 'c-iss1', seq: 3, sessionId: 'issue-s1', taskId: null, nativeThreadId: null, turnId: null, itemId: null, direction: 'output', source: null, text: 'Issue 1 进展', content: { type: 'agentMessage', text: 'Issue 1 进展' }, createdAt: '2026-12-31T08:03:10.000Z' },
        { id: 'c-iss2', seq: 4, sessionId: 'issue-s2', taskId: null, nativeThreadId: null, turnId: null, itemId: null, direction: 'output', source: null, text: 'Issue 2 进展', content: { type: 'agentMessage', text: 'Issue 2 进展' }, createdAt: '2026-12-31T08:04:10.000Z' },
      ],
      managementRevision: 1,
    },
    itemsByProject: { 'p-cross': [issue1, issue2, issue3] },
  });
  const cleanup = createDomEnvironment(backend.api);
  t.after(cleanup);

  const mounted = mountInteractive(() => createElement(App), { runEffects: true });
  let roots = await flush(mounted);

  const projectCard = findVisible(roots, n => n.type === 'button' && String(n.props.className ?? '').includes('project-card'))[0];
  await projectCard.props.onClick();
  roots = await flush(mounted);

  const openHistoryFromActivePane = async () => {
    const paneNode = findVisible(roots, n => n.type === SessionPane)[0];
    assert.ok(paneNode, 'Expected visible SessionPane');
    paneNode.props.ref.current.history();
    roots = await flush(mounted);
  };
  const clickReturnToSession = async (sessionName: string) => {
    const btn = findVisible(roots, n => n.type === 'button' && n.props.title === `回到 ${sessionName} 的会话`)[0];
    assert.ok(btn, `Expected 回到会话 button for "${sessionName}"`);
    btn.props.onClick();
    roots = await flush(mounted);
  };

  // 1. Switch to chat-default (chat view), open SessionHistoryDialog, click 回到会话 for Issue 1 -> routes to issue-session I-1
  findVisible(roots, n => n.type === 'button' && n.props['data-sidebar-session-id'] === 'chat-default')[0].props.onClick();
  roots = await flush(mounted);
  await openHistoryFromActivePane();
  await clickReturnToSession('I-1 跨会话跳转一');
  assert.equal(
    findVisible(roots, n => n.type === 'button' && n.props['data-sidebar-issue-id'] === 'issue-1')[0].props['aria-current'],
    'page',
    '回到会话 from chat view to an Issue session navigates to { kind: "issue-session", issueId: "issue-1" }',
  );

  // 2. From issue-1 view, open SessionHistoryDialog, click 回到会话 for Issue 2 -> routes to issue-session I-2
  await openHistoryFromActivePane();
  await clickReturnToSession('I-2 跨会话跳转二');
  assert.equal(
    findVisible(roots, n => n.type === 'button' && n.props['data-sidebar-issue-id'] === 'issue-2')[0].props['aria-current'],
    'page',
    '回到会话 from issue-1 view to issue-2 session navigates to { kind: "issue-session", issueId: "issue-2" }',
  );

  // 3. From issue-2 view, open SessionHistoryDialog, click 回到会话 for 临时会话 1 -> routes to chat-2
  await openHistoryFromActivePane();
  await clickReturnToSession('临时会话 1');
  assert.equal(
    findVisible(roots, n => n.type === 'button' && n.props['data-sidebar-session-id'] === 'chat-2')[0].props['aria-current'],
    'page',
    '回到会话 from issue view to a chat session navigates to { kind: "chat", sessionId: "chat-2" }',
  );

  // 4. From chat-2 view, open SessionHistoryDialog, click 回到会话 for ComfyUI 助手 -> routes to comfy
  await openHistoryFromActivePane();
  await clickReturnToSession('ComfyUI 助手');
  assert.equal(
    findVisibleButton(roots, '🎨 ComfyUI 画布').props['aria-current'],
    'page',
    '回到会话 from chat view to comfy session navigates to { kind: "comfy" }',
  );

  // 5. Switch to issue-1 view, open SessionHistoryDialog, click 回到会话 for ComfyUI 助手 -> routes from issue view to comfy
  findVisible(roots, n => n.type === 'button' && n.props['data-sidebar-issue-id'] === 'issue-1')[0].props.onClick();
  roots = await flush(mounted);
  await openHistoryFromActivePane();
  await clickReturnToSession('ComfyUI 助手');
  assert.equal(
    findVisibleButton(roots, '🎨 ComfyUI 画布').props['aria-current'],
    'page',
    '回到会话 from issue view to comfy session navigates to { kind: "comfy" }',
  );

  // 6. On unstarted I-3 with unsaved Issue comment draft, pre-configuring + sending first message materializes I-3's session and calls onSelect without triggering cross-route leave check
  findVisible(roots, n => n.type === 'button' && n.props['data-sidebar-issue-id'] === 'issue-3')[0].props.onClick();
  roots = await flush(mounted);
  findVisibleButton(roots, '详情与讨论').props.onClick();
  roots = await flush(mounted);
  findVisible(roots, n => n.type === ReferenceEditor && n.props.label === 'Issue 评论')[0].props.onChange('I-3 未保存评论');
  findVisibleButton(roots, '配置').props.onClick();
  roots = await flush(mounted);
  findVisible(roots, n => n.type === 'textarea' && n.props['aria-label'] === '职责与指令')[0]
    .props.onChange({ target: { value: '围绕 I-3 执行' } });
  findVisibleButton(roots, '会话').props.onClick();
  roots = await flush(mounted);

  let leaveConfirmCalls = 0;
  (globalThis as any).window.confirm = () => { leaveConfirmCalls++; return false; };
  findVisible(roots, n => n.type === ReferenceEditor && n.props.label === '会话消息')[0].props.onChange('启动 I-3 首条消息');
  roots = await flush(mounted);
  const composerForm = findVisible(roots, n => n.type === 'form' && String(n.props.className ?? '').includes('task-composer'))[0];
  await composerForm.props.onSubmit({ preventDefault() {} });
  roots = await flush(mounted);

  assert.equal(leaveConfirmCalls, 0, 'Same-Issue lazy materialization onSelect must not trigger cross-route leave check');
  assert.equal(
    findVisible(roots, n => n.type === 'button' && n.props['data-sidebar-issue-id'] === 'issue-3')[0].props['aria-current'],
    'page',
  );
});

test('ProjectSidebarNav 临时会话 rows support 重命名会话 and 删除空闲会话 via menu/right-click while disabling delete when sessionHasActiveWork is true', async t => {
  const projectSummary: ProjectSummary = {
    id: 'p-chat-menu',
    name: '侧边栏临时会话菜单项目',
    root: 'G:/projects/chat-menu',
    status: 'running',
    mode: 'codex',
    updatedAt: '2026-12-31T08:00:00.000Z',
  };
  const backend = createMockBackend({
    projects: [projectSummary],
    selected: {
      project: projectSummary,
      sessions: [
        {
          id: 'chat-default', kind: 'chat', primaryIssueId: null, name: '默认会话',
          instructions: '', tools: ['get_project_context'], revision: 1, nativeThreadId: null,
          status: 'idle', createdAt: '2026-12-31T08:00:00.000Z', updatedAt: '2026-12-31T08:00:00.000Z',
        },
        {
          id: 'chat-idle', kind: 'chat', primaryIssueId: null, name: '空闲探讨',
          instructions: '', tools: ['get_project_context'], revision: 2, nativeThreadId: null,
          status: 'idle', createdAt: '2026-12-31T08:05:00.000Z', updatedAt: '2026-12-31T08:05:00.000Z',
        },
        {
          id: 'chat-busy', kind: 'chat', primaryIssueId: null, name: '运行中会话',
          instructions: '', tools: ['get_project_context'], revision: 1, nativeThreadId: 'th-busy',
          status: 'running', createdAt: '2026-12-31T08:06:00.000Z', updatedAt: '2026-12-31T08:06:00.000Z',
        },
      ],
      tasks: [{
        id: 'task-busy', sessionId: 'chat-busy', instruction: '正在执行', status: 'running',
        turnId: 'tu-1', nativeThreadId: 'th-busy', attempt: 1, input: null, result: null, error: null,
        createdAt: '2026-12-31T08:06:00.000Z', finishedAt: null,
      }],
      activities: [],
      managementRevision: 1,
    },
  });
  const cleanup = createDomEnvironment(backend.api);
  t.after(cleanup);

  const mounted = mountInteractive(() => createElement(App), { runEffects: true });
  let roots = await flush(mounted);

  const projectCard = findVisible(roots, n => n.type === 'button' && String(n.props.className ?? '').includes('project-card'))[0];
  await projectCard.props.onClick();
  roots = await flush(mounted);

  const triggerEvent = (type: 'click' | 'contextmenu') => ({
    type,
    clientX: 48,
    clientY: 96,
    preventDefault() {},
    stopPropagation() {},
    currentTarget: {
      focus() {},
      getBoundingClientRect: () => ({ left: 20, right: 180, top: 80, bottom: 108 }),
      matches: (sel: string) => sel.includes('.sidebar-chat-more'),
      contains: () => false,
    },
  });

  // 1. Right-click on active session (chat-busy) -> 删除空闲会话 is disabled!
  const busyRowBtn = findVisible(roots, n => n.type === 'button' && n.props['data-sidebar-session-id'] === 'chat-busy')[0];
  busyRowBtn.props.onContextMenu(triggerEvent('contextmenu'));
  roots = await flush(mounted);

  let chatMenu = findVisible(roots, n => n.props?.id === 'chat-session-operations-menu')[0];
  assert.ok(chatMenu, 'Expected #chat-session-operations-menu on right-click');
  const busyDeleteItem = findVisible([chatMenu], n => n.type === 'button' && textOfNode(n).includes('删除空闲会话'))[0];
  assert.ok(busyDeleteItem);
  assert.equal(busyDeleteItem.props.disabled, true, '删除空闲会话 must be disabled when sessionHasActiveWork is true');

  // 2. Click more-button on idle session (chat-idle) -> 重命名会话 updates session name via save_session
  const idleMoreBtn = findVisible(roots, n => n.type === 'button' && n.props['data-sidebar-session-more'] === 'chat-idle')[0];
  assert.ok(idleMoreBtn, 'Expected more button on 临时会话 row');
  idleMoreBtn.props.onClick(triggerEvent('click'));
  roots = await flush(mounted);

  chatMenu = findVisible(roots, n => n.props?.id === 'chat-session-operations-menu')[0];
  assert.ok(chatMenu);
  const renameMenuItem = findVisible([chatMenu], n => n.type === 'button' && textOfNode(n).includes('重命名会话'))[0];
  const deleteMenuItem = findVisible([chatMenu], n => n.type === 'button' && textOfNode(n).includes('删除空闲会话'))[0];
  assert.equal(Boolean(renameMenuItem.props.disabled), false);
  assert.equal(Boolean(deleteMenuItem.props.disabled), false);

  renameMenuItem.props.onClick();
  roots = await flush(mounted);
  const renameDialog = findVisible(roots, n => n.type === 'dialog')[0];
  assert.ok(renameDialog, 'Expected 重命名会话 dialog');
  const renameInput = findVisible([renameDialog], n => n.type === 'input' && n.props['aria-label'] === '会话名称')[0];
  assert.equal(renameInput.props.value, '空闲探讨');
  renameInput.props.onChange({ target: { value: '架构方案临时讨论' } });
  roots = await flush(mounted);

  const renameForm = findVisible([findVisible(roots, n => n.type === 'dialog')[0]], n => n.type === 'form')[0];
  await renameForm.props.onSubmit({ preventDefault() {} });
  roots = await flush(mounted);

  assert.ok(backend.commands.some(
    cmd => cmd.type === 'save_session'
      && cmd.projectId === 'p-chat-menu'
      && cmd.session.id === 'chat-idle'
      && cmd.session.revision === 2
      && cmd.session.name === '架构方案临时讨论',
  ));
  assert.match(
    textOfNode(findVisible(roots, n => n.type === 'button' && n.props['data-sidebar-session-id'] === 'chat-idle')[0]),
    /架构方案临时讨论/,
  );

  // 3. Select chat-idle, type an unsent draft, then delete via sidebar menu -> confirms, dispatches delete_session, discards draft, and falls back to 默认会话
  findVisible(roots, n => n.type === 'button' && n.props['data-sidebar-session-id'] === 'chat-idle')[0].props.onClick();
  roots = await flush(mounted);
  findVisible(roots, n => n.type === ReferenceEditor && n.props.label === '会话消息')[0].props.onChange('待清理的临时会话草稿');
  roots = await flush(mounted);

  findVisible(roots, n => n.type === 'button' && n.props['data-sidebar-session-id'] === 'chat-idle')[0]
    .props.onContextMenu(triggerEvent('contextmenu'));
  roots = await flush(mounted);
  chatMenu = findVisible(roots, n => n.props?.id === 'chat-session-operations-menu')[0];
  findVisible([chatMenu], n => n.type === 'button' && textOfNode(n).includes('删除空闲会话'))[0].props.onClick();
  roots = await flush(mounted);

  const deleteDialog = findVisible(roots, n => n.type === 'dialog')[0];
  assert.ok(deleteDialog, 'Expected 删除空闲会话 confirmation dialog');
  assert.match(textOfNode(deleteDialog), /架构方案临时讨论/);
  await findVisibleButton([deleteDialog], '确认删除').props.onClick();
  roots = await flush(mounted);

  assert.ok(backend.commands.some(
    cmd => cmd.type === 'delete_session' && cmd.projectId === 'p-chat-menu' && cmd.sessionId === 'chat-idle',
  ));
  assert.equal(findVisible(roots, n => n.type === 'button' && n.props['data-sidebar-session-id'] === 'chat-idle').length, 0);
  assert.equal(
    findVisible(roots, n => n.type === 'button' && n.props['data-sidebar-session-id'] === 'chat-default')[0].props['aria-current'],
    'page',
    'Deleting the active chat session falls back to 默认会话',
  );
});
