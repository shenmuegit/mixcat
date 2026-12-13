import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { mergeUpdate } from '../shared/snapshots.js';
import type { AppReply, AppSnapshot, AppUpdate, CommandEnvelope, CommandReceipt, DesktopApi } from '../shared/types.js';
import type { FeedSnapshot } from '../shared/feed.js';
import type { PanelSnapshot } from '../shared/panels.js';

type Version = { generation?: number; revision?: number };
type Cursor = Version & { projectId?: string };
interface EngineTransport {
  command(envelope: CommandEnvelope): Promise<AppReply>;
  inspect(id: string): Promise<CommandReceipt>;
  poll(cursor: Cursor): Promise<AppUpdate | null>;
  pollFeed?(cursor: Version): Promise<FeedSnapshot | null>;
}

function newer(value: Version, cursor: Version) {
  return (value.generation ?? 0) > (cursor.generation ?? -1)
    || (value.generation ?? 0) === cursor.generation && (value.revision ?? 0) > (cursor.revision ?? -1);
}

// One long poll per channel. An abandoned response cannot reach a later subscriber.
function stream<T>(read: (reconnecting: boolean, active: () => boolean) => Promise<T | null>) {
  const listeners = new Set<(item: T) => void>();
  let epoch = 0, running = false;
  async function poll() {
    if (running) return;
    running = true;
    let retry = 0;
    try {
      while (listeners.size) {
        const start = Date.now(), current = epoch;
        const active = () => epoch === current && listeners.size > 0;
        let value: T | null = null;
        try {
          value = await read(retry > 0, active);
          retry = 0;
        } catch {
          retry = Math.min(4000, retry ? retry * 2 : 250);
        }
        if (value && active()) for (const listener of listeners) {
          try { listener(value); } catch (error) { console.error(error); }
        }
        const delay = retry || Math.max(0, 100 - (Date.now() - start));
        if (listeners.size && delay) await new Promise(done => setTimeout(done, delay));
      }
    } finally {
      running = false;
    }
  }
  return (listener: (value: T) => void) => {
    listeners.add(listener);
    void poll();
    return () => {
      if (listeners.delete(listener) && !listeners.size) epoch++;
    };
  };
}

export function createDesktopApi(transport?: EngineTransport, call: typeof invoke = invoke): DesktopApi {
  const engine: EngineTransport = transport ?? {
    command: envelope => call('engine_command', { envelope }),
    inspect: id => call('engine_inspect', { id }),
    poll: cursor => call('engine_subscribe', { cursor }),
  };
  const pollFeed = engine.pollFeed ?? (cursor => call<FeedSnapshot | null>('engine_subscribe_feed', { cursor }));
  const channel = <T>(channel: string, input: unknown) => call<T>('engine_channel', { channel, input });
  let selected: AppSnapshot | null = null, navigation = 0;
  let opening: Promise<void> | undefined;
  let feed: Version = {};

  async function snapshot(projectId?: string) {
    const reply = await engine.command({
      id: crypto.randomUUID(),
      command: { type: 'snapshot', ...(projectId && { projectId }), background: true },
    });
    return reply.snapshot;
  }

  const subscribe = stream<AppUpdate>(async (reconnecting, active) => {
    if (opening) await opening;
    if (!active()) return null;
    const change = navigation;
    const projectId = selected?.selected?.project.id;
    const current = () => active() && change === navigation;
    const cursor: Cursor = {
      ...(projectId && { projectId }),
      ...(!reconnecting && selected?.generation !== undefined && { generation: selected.generation }),
      ...(!reconnecting && selected?.revision !== undefined && { revision: selected.revision }),
    };
    // Start listening before reading the reconnect snapshot. Hold a concurrent
    // update until both have arrived, then merge in generation/revision order.
    const reading = engine.poll(cursor);
    const [update, fresh] = await Promise.all([reading, reconnecting ? snapshot(projectId) : undefined]);
    if (!current()) return null;
    let next = selected;
    if (fresh) next = mergeUpdate(next, { kind: 'full', snapshot: fresh }).snapshot;
    if (update) {
      const id = update.kind === 'full' ? update.snapshot.selected?.project.id : update.projectId;
      if (id && projectId && id !== projectId) return null;
      let merged = mergeUpdate(next, update);
      if (merged.resyncProjectId) {
        const latest = await snapshot(merged.resyncProjectId);
        if (!current()) return null;
        merged = mergeUpdate(latest, update);
        if (merged.resyncProjectId) throw Error('工作台历史仍有缺失，需要重新同步。');
      }
      next = merged.snapshot;
    }
    if (!next || !newer(next, selected ?? {})) return null;
    selected = next;
    return { kind: 'full', snapshot: next };
  });

  const subscribeFeed = stream<FeedSnapshot>(async (reconnecting, active) => {
    const update = await pollFeed(reconnecting ? {} : { ...feed });
    if (!active() || !update || !newer(update, feed)) return null;
    feed = { generation: update.generation, revision: update.revision };
    return update;
  });

  return {
    subscribe, subscribeFeed,
    getEngineAutostart: () => call('engine_autostart'),
    setEngineAutostart: enabled => call('engine_autostart', { enabled }),
    async command(envelope) {
      const { command } = envelope;
      const navigating = command.type === 'snapshot' && !!command.projectId && !command.background
        || command.type === 'create_project' || command.type === 'create_demo'
        || command.type === 'delete_project' && command.projectId === selected?.selected?.project.id;
      let release: (() => void) | undefined;
      if (navigating) {
        navigation++;
        opening = new Promise<void>(done => { release = done; });
      }
      const change = navigation;
      try {
        const result = await engine.command(envelope);
        // Only a navigation establishes a new baseline. Other replies go to
        // their caller, while the live cursor advances on actual publication.
        if (change === navigation && (navigating ||
            !selected && !opening && command.type === 'snapshot' && !command.background)) {
          selected = mergeUpdate(selected, { kind: 'full', snapshot: result.snapshot }).snapshot;
        }
        return result;
      } finally {
        if (navigating && change === navigation) opening = undefined;
        release?.();
      }
    },
    inspect: id => engine.inspect(id),
    canvases: input => channel('canvases', input),
    documentMedia: input => channel('documentMedia', input),
    comfyWorkspace: input => channel('comfyWorkspace', input),
    comfyProviders: input => channel('comfyProviders', input),
    setTheme: theme => call('desktop_theme', { theme }),
    setUnsaved: (projectId, dirty) => call('desktop_unsaved', { projectId, dirty }),
    setFeedUnsaved: dirty => call('desktop_feed_unsaved', { dirty }),
    openExternal: url => call('desktop_external', { url }),
    chooseDirectory: () => call('choose_directory'),
    chooseAttachments: (projectId, nodeId) => call('choose_attachments', { projectId, nodeId }),
    previewAttachment: (projectId, nodeId, artifactId, thumbnail) =>
      call('preview_attachment', { projectId, nodeId, artifactId, thumbnail }),
    choosePanelFile: (projectId, nodeId, generation) => call('choose_panel_file', { projectId, nodeId, generation }),
    panel: command => call('panel_command', { command }),
    subscribePanels(listener) {
      let disposed = false;
      const handler = listen<PanelSnapshot>('mixcat-panels', event => { if (!disposed) listener(event.payload); });
      void handler.catch(console.error);
      return () => {
        if (disposed) return;
        disposed = true;
        void handler.then(remove => remove(), () => {});
      };
    },
  };
}
