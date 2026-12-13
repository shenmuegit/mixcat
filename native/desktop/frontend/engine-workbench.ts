import type { AppReply, AppSnapshot, AppUpdate, CommandEnvelope, CommandReceipt, DesktopApi } from '../../../src/shared/types.js';
import { createWorkbenchFixtureApi } from './workbench-fixture';

export interface EngineWorkbenchTransport {
  command(envelope: CommandEnvelope): Promise<AppReply>;
  inspect(id: string): Promise<CommandReceipt>;
  poll(cursor: EngineUpdateCursor): Promise<AppUpdate | null>;
}

export interface EngineUpdateCursor { projectId?: string; generation?: number; revision?: number; }

/** Project state and task execution belong to the continuing Rust engine. */
export function createEngineWorkbenchApi(transport: EngineWorkbenchTransport): DesktopApi {
  const listeners = new Set<(update: AppUpdate) => void>();
  let cursor: EngineUpdateCursor = {}, navigation = 0, opening = false, polling = false;
  function observe(snapshot: AppSnapshot) {
    const generation = snapshot.generation ?? 0, revision = snapshot.revision ?? 0;
    if (generation < (cursor.generation ?? -1)
      || generation === cursor.generation && revision < (cursor.revision ?? -1)) return;
    const projectId = snapshot.selected?.project.id;
    cursor = {
      ...(projectId && { projectId }),
      ...(snapshot.generation !== undefined && { generation: snapshot.generation }),
      ...(snapshot.revision !== undefined && { revision: snapshot.revision }),
    };
  }
  async function poll() {
    if (polling || opening || !listeners.size) return;
    polling = true;
    let retryDelay = 250;
    try {
      while (listeners.size && !opening) {
        const currentNavigation = navigation, started = Date.now();
        let delay = 0;
        try {
          const update = await transport.poll({ ...cursor });
          if (currentNavigation === navigation && listeners.size && update?.kind === 'full') {
            const { generation = 0, revision = 0 } = update.snapshot;
            if (generation > (cursor.generation ?? -1)
              || generation === (cursor.generation ?? -1) && revision > (cursor.revision ?? -1)) {
              observe(update.snapshot);
              for (const listener of listeners) listener(update);
            }
          }
          retryDelay = 250;
          // A disconnected or old engine may answer immediately without holding the request.
          delay = Math.max(0, 100 - (Date.now() - started));
        } catch {
          delay = retryDelay;
          retryDelay = Math.min(retryDelay * 2, 4_000);
        }
        if (listeners.size && delay) await new Promise(done => setTimeout(done, delay));
      }
    } finally {
      polling = false;
      if (listeners.size && !opening) void poll();
    }
  }
  return {
    ...createWorkbenchFixtureApi(),
    async command(envelope) {
      if (['snapshot', 'start', 'send_message', 'pause', 'pause_node', 'resume', 'resume_node', 'stop'].includes(envelope.command.type)) {
        const command = envelope.command;
        const navigating = command.type === 'snapshot' && !!command.projectId && !command.background;
        if (navigating) { navigation++; opening = true; }
        const currentNavigation = navigation;
        try {
          const reply = await transport.command(envelope);
          if (currentNavigation === navigation && !(command.type === 'snapshot' && command.background)
            && (navigating || !opening && (!cursor.projectId || reply.snapshot.selected?.project.id === cursor.projectId))) observe(reply.snapshot);
          return reply;
        } finally {
          if (navigating && currentNavigation === navigation) { opening = false; void poll(); }
        }
      }
      if (envelope.command.type !== 'feed_snapshot') throw Error('当前引擎尚未接入该操作。');
      const reply = await transport.command({ id: envelope.id, command: { type: 'snapshot', background: true } });
      // The current App mounts its feed subscription before that business is migrated.
      return { ...reply, feed: { snapshot: {
        generation: reply.snapshot.generation ?? 0, revision: reply.snapshot.revision ?? 0,
        unreadCount: 0, collections: [], runsNeedingAttention: [], storageError: null,
      } } };
    },
    inspect: id => transport.inspect(id),
    subscribe(listener) {
      listeners.add(listener);
      void poll();
      return () => { listeners.delete(listener); };
    },
  };
}
