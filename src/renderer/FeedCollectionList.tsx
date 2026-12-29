import { useEffect, useRef, useState, type MouseEvent, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from 'react';
import type { FeedCollectionSummary } from '../shared/feed';
import type { NativeAgentId } from '../shared/types';
import { feedTime, feedRunLabel, scheduleLabel } from './FeedCollection';
import { useFeedForm, useFeedPage, type FeedFormMemory } from './FeedForms';
import type { FeedExecute } from './FeedWorkspace';
import { Icon } from './Icon';
import { Dialog } from './Dialog';
export { FeedNewCollection } from './FeedNewCollection';
function FeedEditCollection({ item, execute, memory, onClose, onDone, disabled }: { item: FeedCollectionSummary; execute: FeedExecute; memory?: FeedFormMemory; onClose(): void; onDone(): void; disabled: boolean }) {
  const initial = { name: item.name, instruction: item.instruction, base: { name: item.name, instruction: item.instruction, revision: item.revision } };
  const form = useFeedForm(`collection:${item.id}:edit`, initial, memory), name = useRef<HTMLInputElement>(null);
  const [error, setError] = useState(''), [saving, setSaving] = useState(false);
  const fields = form.value.fields, blocked = disabled || saving || !!form.value.pending;
  async function save() {
    setError(''); setSaving(true);
    try {
      const changes = { ...(fields.name !== fields.base.name ? { name: fields.name.trim() } : {}), ...(fields.instruction !== fields.base.instruction ? { instruction: fields.instruction } : {}) };
      if (await form.submit({ type: 'edit_feed_collection', collectionId: item.id, expectedRevision: fields.base.revision, requestId: crypto.randomUUID(), changes }, execute, initial)) onDone();
    } catch (caught) {
      setError(String(caught));
      if (String(caught).includes('采集任务版本冲突')) {
        try {
          const current = (await execute({ type: 'get_feed_collection', collectionId: item.id })).collection!.collection;
          form.change({ name: fields.name === fields.base.name ? current.name : fields.name, instruction: fields.instruction === fields.base.instruction ? current.instruction : fields.instruction, base: { name: current.name, instruction: current.instruction, revision: current.revision } });
        } catch (refreshError) { setError(`${String(caught)} ${String(refreshError)}`); }
      }
    } finally { setSaving(false); }
  }
  return <Dialog title="编辑信息流" initialFocus={name} onClose={() => { if (!saving) onClose(); }}><form className="form-stack" onSubmit={event => { event.preventDefault(); void save(); }}>
    <label>名称<input ref={name} required maxLength={512} value={fields.name} disabled={blocked} onChange={event => form.change({ ...fields, name: event.target.value })} /></label>
    <label>采集目标<textarea rows={5} value={fields.instruction} disabled={blocked} onChange={event => form.change({ ...fields, instruction: event.target.value })} /></label>
    {error && <p className="inline-error" role="alert">{error}</p>}
    {form.value.pending && <p role="status">保存请求尚待确认，重试会核实原操作。</p>}
    <div className="modal-actions"><button type="button" className="button secondary" disabled={saving} onClick={onClose}>取消</button><button type="submit" className="button primary" disabled={disabled || saving || !fields.name.trim()}>{saving ? '保存中…' : form.value.pending ? '重试保存' : '保存'}</button></div>
  </form></Dialog>;
}
function FeedDeleteCollection({ item, execute, memory, onClose, onDone, onRefresh, disabled }: { item: FeedCollectionSummary; execute: FeedExecute; memory?: FeedFormMemory; onClose(): void; onDone(): void; onRefresh(): void; disabled: boolean }) {
  const form = useFeedForm(`collection:${item.id}:delete`, {}, memory), cancel = useRef<HTMLButtonElement>(null);
  const [error, setError] = useState('');
  const blocked = !!item.activeRun;
  async function remove() {
    setError('');
    try { if (await form.submit({ type: 'delete_feed_collection', collectionId: item.id, expectedRevision: item.revision, requestId: crypto.randomUUID() }, execute, {})) onDone(); }
    catch (caught) { setError(String(caught)); onRefresh(); }
  }
  return <Dialog title="删除信息流" initialFocus={cancel} onClose={() => { if (!form.busy) onClose(); }}><form className="form-stack" onSubmit={event => { event.preventDefault(); void remove(); }}>
    <p>永久删除「{item.name}」？</p><p className="muted">本地会话、排队输入和执行结果将一并删除，定时采集将停止。</p>
    {blocked && <p role="status">删除前必须先安全停止并核对当前运行。</p>}
    {error && <p className="inline-error" role="alert">{error}</p>}
    {form.value.pending && <p role="status">删除请求尚待确认，重试会核实原操作。</p>}
    <div className="modal-actions"><button ref={cancel} type="button" className="button secondary" disabled={form.busy} onClick={onClose}>取消</button><button className="button primary danger-button" disabled={disabled || blocked || form.busy}>{form.busy ? '删除中…' : form.value.pending ? '重试删除' : '永久删除'}</button></div>
  </form></Dialog>;
}
export function FeedCollectionList({ execute, revision, onOpen, onNew, onError, memory, disabled = false, active = true, activeAgent = 'codex', compact = false, selectedId, onDeleted, beforeCollections, rememberedPageCount }: {
  execute: FeedExecute; revision: string; onOpen(id: string, button: HTMLButtonElement): void; onNew(button: HTMLButtonElement): void;
  onError(message: string): void; memory?: FeedFormMemory; disabled?: boolean; active?: boolean; activeAgent?: NativeAgentId; compact?: boolean; selectedId?: string;
  onDeleted?(id: string): void; beforeCollections?: ReactNode; rememberedPageCount?: RefObject<number>;
}) {
  const agentName = activeAgent === 'antigravity' ? 'Antigravity' : 'Codex';
  const [refresh, setRefresh] = useState(0), [menu, setMenu] = useState<{ item: FeedCollectionSummary; x: number; y: number } | null>(null), [deleting, setDeleting] = useState<FeedCollectionSummary | null>(null), [editing, setEditing] = useState<FeedCollectionSummary | null>(null);
  const [pressedPage, setPressedPage] = useState<{
    pointerId: number; items: FeedCollectionSummary[]; cursor: string | null; beforeCollections?: ReactNode;
  } | null>(null);
  const list = useRef<HTMLElement>(null), menuRef = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement | null>(null);
  const page = useFeedPage<FeedCollectionSummary>({ type: 'list_feed_collections' }, 'collectionPage', execute, `${revision}:${refresh}`, onError, undefined, rememberedPageCount);
  const { items, cursor } = pressedPage ?? page;
  const contentBeforeRows = pressedPage ? pressedPage.beforeCollections : beforeCollections;
  useEffect(() => {
    if (!active || disabled) {
      setMenu(null);
      setDeleting(null);
      setEditing(null);
      setPressedPage(null);
      return;
    }
    const clearPress = () => setPressedPage(null);
    window.addEventListener('blur', clearPress);
    return () => window.removeEventListener('blur', clearPress);
  }, [active, disabled]);
  useEffect(() => {
    if (!menu) return;
    menuRef.current?.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true });
    const close = () => setMenu(null);
    const outside = (event: PointerEvent) => { if (!menuRef.current?.contains(event.target as HTMLElement)) close(); };
    const key = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); close(); trigger.current?.focus({ preventScroll: true }); }
      else if (event.key === 'Tab') { close(); trigger.current?.focus({ preventScroll: true }); }
      else if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
        event.preventDefault();
        const buttons = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('button') ?? [])], current = buttons.indexOf(document.activeElement as HTMLButtonElement);
        const index = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (current + (event.key === 'ArrowUp' ? -1 : 1) + buttons.length) % buttons.length;
        buttons[index]?.focus();
      }
    };
    document.addEventListener('pointerdown', outside); document.addEventListener('keydown', key); document.addEventListener('scroll', close, true); window.addEventListener('resize', close);
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', key); document.removeEventListener('scroll', close, true); window.removeEventListener('resize', close); };
  }, [menu]);
  function openMenu(event: MouseEvent<HTMLButtonElement> | KeyboardEvent<HTMLButtonElement>, item: FeedCollectionSummary) {
    event.preventDefault(); if (disabled || !active) return;
    trigger.current = event.currentTarget; const rect = event.currentTarget.getBoundingClientRect();
    setMenu({ item, x: 'clientX' in event ? event.clientX : rect.left + 12, y: 'clientY' in event ? event.clientY : rect.bottom });
  }
  function closeDialog() { setDeleting(null); setEditing(null); requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true })); }
  function preservePressedPage(event: ReactPointerEvent<HTMLButtonElement>) {
    if (active && !disabled && event.isPrimary && event.pointerType === 'mouse' && event.button === 0) {
      setPressedPage({ pointerId: event.pointerId, items, cursor, beforeCollections: contentBeforeRows });
    }
  }
  function releasePressedPage(event: ReactPointerEvent<HTMLElement>) {
    if (event.pointerId !== pressedPage?.pointerId) return;
    // The click follows pointerup. Apply the latest page on the next frame.
    requestAnimationFrame(() => setPressedPage(current => current === pressedPage ? null : current));
  }
  return <section ref={list} className={`feed-collection-list${compact ? ' sidebar-feed-list' : ''}`} aria-label={compact ? '信息流列表' : '采集任务'} tabIndex={-1}
    onPointerUp={releasePressedPage} onPointerCancel={releasePressedPage} onPointerLeave={releasePressedPage}>
    {compact && <header><h2>信息流</h2><button type="button" className="icon-button" aria-label="新建信息流" title="新建信息流" disabled={disabled} onClick={event => onNew(event.currentTarget)}><Icon name="plus" size={16} /></button></header>}
    {contentBeforeRows}
    {items.length ? <div className={compact ? 'workspace-list' : 'project-grid'}>{items.map(item => <button className={compact ? `sidebar-feed-item${selectedId === item.id ? ' active' : ''}` : 'project-card feed-card'}
      type="button" key={item.id} aria-label={item.name} aria-current={compact && selectedId === item.id ? 'page' : undefined} aria-haspopup="menu"
      onPointerDown={preservePressedPage}
      onClick={event => onOpen(item.id, event.currentTarget)}
      onContextMenu={event => openMenu(event, item)}
      onKeyDown={event => { if (event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10') openMenu(event, item); }}>
      {compact ? <><Icon name="nodes" size={14} /><span className="sidebar-item-copy"><span>{item.name}</span><small>{item.requestCount || item.attentionCount ? '需要你处理' : item.queueHeld ? '队列待继续' : item.activeRun ? feedRunLabel(item.activeRun) : scheduleLabel(item.schedule)}</small></span></> : <>
      <div className="project-card-top"><span className="project-icon"><Icon name="nodes" size={22} /></span><span className="feed-card-status">{item.requestCount || item.attentionCount ? '需要你处理' : item.queueHeld ? '队列待继续' : item.activeRun ? feedRunLabel(item.activeRun) : scheduleLabel(item.schedule)}</span></div>
      <h2>{item.name}</h2><p className="feed-card-objective">{item.instruction || '待沟通目标'}</p>
      {item.latestResult ? <div className="feed-card-result"><h3>{item.latestResult.title}</h3><p>{item.latestResult.excerpt}</p><time dateTime={item.latestResult.collectedAt}>{feedTime(item.latestResult.collectedAt)}</time></div> : <p className="muted">尚无执行结果</p>}
      </>}
    </button>)}</div> : compact ? <p className="sidebar-empty">暂无信息流</p> : <section className="empty-workspace"><Icon name="nodes" size={32} /><h2>从一个采集开始</h2><p>和 {agentName} 沟通目标，定时收集你关注的信息。</p><button className="button secondary" disabled={disabled} onClick={event => onNew(event.currentTarget)}><Icon name="plus" size={16} />新建采集</button></section>}
    {cursor && <button className="button secondary" disabled={page.loading} onClick={() => void page.more()}>加载更多采集</button>}
    {menu && <div ref={menuRef} className="canvas-context-menu project-context-menu" role="menu" aria-label="信息流操作" style={{ left: Math.max(8, Math.min(menu.x, window.innerWidth - 190)), top: Math.max(32, Math.min(menu.y, window.innerHeight - 110)) }}><button type="button" role="menuitem" onClick={() => { setEditing(menu.item); setMenu(null); }}>编辑信息流</button><button type="button" role="menuitem" className="danger-button" onClick={() => { setDeleting(menu.item); setMenu(null); }}>删除信息流</button></div>}
    {editing && <FeedEditCollection key={editing.id} item={editing} memory={memory} execute={execute} disabled={disabled} onClose={closeDialog} onDone={() => { closeDialog(); setRefresh(n => n + 1); }} />}
    {deleting && <FeedDeleteCollection key={deleting.id} item={page.items.find(item => item.id === deleting.id) ?? deleting} memory={memory} execute={execute} disabled={disabled} onClose={closeDialog} onRefresh={() => setRefresh(n => n + 1)} onDone={() => { onDeleted?.(deleting.id); setDeleting(null); setRefresh(n => n + 1); requestAnimationFrame(() => list.current?.focus({ preventScroll: true })); }} />}
  </section>;
}
