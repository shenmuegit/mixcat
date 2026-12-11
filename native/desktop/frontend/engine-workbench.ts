import type { AppReply, CommandEnvelope, CommandReceipt, DesktopApi } from '../../../src/shared/types.js';
import { createWorkbenchFixtureApi } from './workbench-fixture';

export interface EngineWorkbenchTransport {
  command(envelope: CommandEnvelope): Promise<AppReply>;
  inspect(id: string): Promise<CommandReceipt>;
}

/** Read-only integration stage. Project snapshots come from the separate Rust engine. */
export function createEngineWorkbenchApi(transport: EngineWorkbenchTransport): DesktopApi {
  return {
    ...createWorkbenchFixtureApi(),
    async command(envelope) {
      if (envelope.command.type === 'snapshot') return transport.command(envelope);
      if (envelope.command.type !== 'feed_snapshot') throw Error('当前连接仅支持读取项目快照。');
      const reply = await transport.command({ id: envelope.id, command: { type: 'snapshot', background: true } });
      // The current App mounts its feed subscription before that business is migrated.
      return { ...reply, feed: { snapshot: {
        generation: reply.snapshot.generation ?? 0, revision: reply.snapshot.revision ?? 0,
        unreadCount: 0, collections: [], runsNeedingAttention: [], storageError: null,
      } } };
    },
    inspect: id => transport.inspect(id),
  };
}
