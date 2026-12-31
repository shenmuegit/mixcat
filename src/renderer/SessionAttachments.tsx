import { useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type Dispatch, type ReactElement, type RefObject, type SetStateAction } from 'react';
import { attachmentPreviewMime } from '../shared/attachment-preview';
import type { WorkContext } from '../shared/project-items';
import type { NativeInput } from '../shared/types';
import { Dialog } from './Dialog';
import { Icon } from './Icon';
import type { ImagePreviewItem } from './ImageAttachmentPreview';
import { SessionAttachmentContext, SessionAttachmentImports, type AttachmentSelection } from './session-attachment-imports';

export type SessionDraftRecord = { text: string; attachments: NativeInput[]; context?: WorkContext };
export type SessionDraftMap = Record<string, SessionDraftRecord>;
type DepartingAttachment = { sessionId: string; item: NativeInput; index: number };

export type AttachmentPreviewTarget = {
  projectId: string;
  sessionId: string;
  artifactId: string;
  label: string;
  trigger: HTMLButtonElement;
  images?: ImagePreviewItem[];
};

export function attachmentLabel(input: NativeInput) {
  if (input.mixcatAttachment?.name) return input.mixcatAttachment.name;
  if (typeof input.path === 'string') return input.path.split(/[\\/]/).at(-1) ?? input.type;
  if (typeof input.text === 'string') return input.text.split('\n')[0].replace(/^附件：/, '');
  return String(input.name ?? input.type);
}

export async function readAttachmentMedia(projectId: string, sessionId: string, artifactId: string, thumbnail: boolean) {
  const preview = window.mixcat.previewAttachment;
  if (!preview) throw new Error('附件预览暂不可用。');
  const result = await preview(projectId, sessionId, artifactId, thumbnail);
  if (!result) throw new Error('此附件没有可用的预览。');
  return result;
}

export function attachmentPreviewError(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).replace(/^.*?Error: /, '');
}

function useAttachmentMedia(projectId: string, sessionId: string, artifactId: string | undefined, thumbnail: boolean) {
  const [media, setMedia] = useState<{ url: string; mime: string } | { error: string } | null>(null);
  useEffect(() => {
    if (!artifactId) return;
    let cancelled = false;
    void readAttachmentMedia(projectId, sessionId, artifactId, thumbnail).then(result => {
      if (!cancelled) setMedia(result);
    }).catch(error => {
      if (!cancelled) setMedia({ error: attachmentPreviewError(error) });
    });
    return () => { cancelled = true; };
  }, [projectId, sessionId, artifactId, thumbnail]);
  return media;
}

function AttachmentTile({ projectId, sessionId, item, label, ordinal, mime, departing, onPreview, onRemove }: {
  projectId: string; sessionId: string; item: NativeInput; label: string; ordinal?: number; mime?: string; departing: boolean;
  onPreview?(trigger: HTMLButtonElement): void; onRemove(): void;
}) {
  const tile = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [thumbnailFailed, setThumbnailFailed] = useState(false);
  const registration = item.mixcatAttachment;
  const image = !!registration && mime?.startsWith('image/');
  useEffect(() => {
    if (!image || !tile.current) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) return;
      setVisible(true);
      observer.disconnect();
    });
    observer.observe(tile.current);
    return () => observer.disconnect();
  }, [image]);
  const thumbnail = useAttachmentMedia(projectId, sessionId, visible && image ? registration?.artifact_id : undefined, true);
  const unavailable = thumbnailFailed || !!(thumbnail && 'error' in thumbnail);
  const visual = thumbnail && 'url' in thumbnail && !thumbnailFailed
    ? <img src={thumbnail.url} alt="" onError={() => setThumbnailFailed(true)} />
    : <Icon name={unavailable ? 'alert' : image ? 'canvas' : mime ? 'play' : 'note'} size={onPreview ? 20 : 16} />;
  const duplicateLabel = ordinal ? `同名附件第 ${ordinal} 项 ${label}` : null;
  const ordinalMark = ordinal ? <span className="session-attachment-ordinal" aria-hidden="true">{ordinal}</span> : null;
  const previewLabel = `预览${duplicateLabel ?? ` ${label}`}${unavailable ? '，缩略图不可用' : ''}`;
  const removeLabel = `移除${duplicateLabel ?? `附件 ${label}`}`;
  const name = <span className="session-attachment-label" title={duplicateLabel ?? label}>{!onPreview && ordinalMark}{label}</span>;
  const removeButton = <button type="button" className="icon-button attachment-remove-button"
    title={removeLabel} aria-label={removeLabel} onClick={event => {
      const remove = event.currentTarget;
      if (document.activeElement === remove) {
        const controls = Array.from(remove.closest('.session-attachments')?.querySelectorAll<HTMLButtonElement>('.session-attachment:not([inert]) .attachment-remove-button') ?? []);
        const index = controls.indexOf(remove);
        const next = controls[index + 1] ?? controls[index - 1] ?? remove.form?.querySelector<HTMLElement>('.session-attach:not(:disabled)');
        (next ?? remove.form?.querySelector<HTMLElement>('#task-instruction'))?.focus();
      }
      onRemove();
    }}><Icon name="close" size={14} /></button>;
  return <div className="session-attachment" data-attachment-id={departing ? undefined : registration?.artifact_id} data-file={!onPreview || undefined}
    data-departing={departing || undefined} inert={departing} aria-hidden={departing || undefined} ref={tile}>
    {registration && !departing && <span className="session-attachment-cue" aria-hidden="true" />}
    {onPreview ? <>
      <div className="session-attachment-visual">
        <button type="button" className="session-attachment-surface attachment-preview-button" title={previewLabel}
          data-unavailable={unavailable || undefined} aria-label={previewLabel} onClick={event => onPreview(event.currentTarget)}>{visual}</button>
        {ordinalMark}
        {removeButton}
      </div>
      {name}
    </> : <>{visual}{name}{removeButton}</>}
  </div>;
}

export function AttachmentPreviewDialog({ projectId, sessionId, artifactId, label, onClose, onReselect }: {
  projectId: string; sessionId: string; artifactId: string; label: string; onClose(): void; onReselect(): void;
}) {
  const media = useAttachmentMedia(projectId, sessionId, artifactId, false);
  const [decodeFailed, setDecodeFailed] = useState(false);
  const error = decodeFailed ? '无法播放或显示此文件。' : media && 'error' in media ? media.error : undefined;
  return <Dialog title={`预览 ${label}`} onClose={onClose}>
    <div className="session-attachment-preview">
      {error ? <>
        <p className="inline-error" role="alert">{error}</p>
        <button type="button" className="button secondary" onClick={onReselect}>重新选择</button>
      </> : media && 'url' in media ? (
        media.mime.startsWith('image/') ? <img src={media.url} alt={label} onError={() => setDecodeFailed(true)} /> :
        media.mime.startsWith('video/') ? <video src={media.url} aria-label={label} controls onError={() => setDecodeFailed(true)} /> :
        <audio src={media.url} aria-label={label} controls onError={() => setDecodeFailed(true)} />
      ) : <p className="field-note" role="status">正在读取附件…</p>}
    </div>
  </Dialog>;
}

export function SessionAttachmentsGroup({
  projectId,
  sessionId,
  tiles,
  attachments,
  onPreview,
  onRemove,
}: {
  projectId: string;
  sessionId: string;
  tiles: readonly { item: NativeInput; departing: boolean }[];
  attachments: readonly NativeInput[];
  onPreview(preview: AttachmentPreviewTarget): void;
  onRemove(item: NativeInput, index: number): void;
}) {
  if (!tiles.length) return null;
  const media: ReactElement[] = [], files: ReactElement[] = [];
  const labels = tiles.map(({ item }) => attachmentLabel(item));
  const nameCounts = new Map<string, number>(), ordinals = new Map<string, number>();
  for (const label of labels) nameCounts.set(label, (nameCounts.get(label) ?? 0) + 1);
  for (const [index, { item, departing }] of tiles.entries()) {
    const label = labels[index];
    const ordinal = (ordinals.get(label) ?? 0) + 1;
    ordinals.set(label, ordinal);
    const artifactId = item.mixcatAttachment?.artifact_id;
    const mime = attachmentPreviewMime(label) ?? undefined;
    const preview = artifactId && mime
      ? (trigger: HTMLButtonElement) => {
        const images = mime.startsWith('image/') ? attachments.flatMap(attachment => {
          const imageLabel = attachmentLabel(attachment);
          const id = attachment.mixcatAttachment?.artifact_id;
          return id && attachmentPreviewMime(imageLabel)?.startsWith('image/') ? [{ id, label: imageLabel }] : [];
        }) : undefined;
        onPreview({ projectId, sessionId, artifactId, label, trigger, images });
      }
      : undefined;
    const group = preview ? media : files;
    group.push(<AttachmentTile key={artifactId ?? index} projectId={projectId} sessionId={sessionId} item={item} label={label} mime={mime}
      ordinal={nameCounts.get(label) === 1 ? undefined : ordinal}
      departing={departing} onPreview={preview}
      onRemove={() => onRemove(item, index)} />);
  }
  return <div className="session-attachments" role="group" aria-label="已选附件">
    {media.length > 0 && <div className="attachment-list">{media}</div>}
    {files.length > 0 && <div className="attachment-list session-file-attachments">{files}</div>}
  </div>;
}

export function useSessionAttachmentController({
  projectId,
  selectedSessionId,
  draftKey,
  tab,
  visible,
  obscured,
  windowFocused,
  modalExtraOpen,
  drafts,
  setDrafts,
  composerRef,
  composerContextRef,
  onNudgeAttach,
  onCancelNudge,
}: {
  projectId: string;
  selectedSessionId?: string;
  draftKey: string;
  tab: 'conversation' | 'config' | 'panels';
  visible: boolean;
  obscured: boolean;
  windowFocused: boolean;
  modalExtraOpen: boolean;
  drafts: SessionDraftMap;
  setDrafts: Dispatch<SetStateAction<SessionDraftMap>>;
  composerRef: RefObject<HTMLFormElement | null>;
  composerContextRef: RefObject<HTMLDivElement | null>;
  onNudgeAttach(): void;
  onCancelNudge(): void;
}) {
  const sharedImports = useContext(SessionAttachmentContext);
  const [attachmentImports] = useState(() => sharedImports?.imports ?? new SessionAttachmentImports());
  const attachmentNavigationPending = !!sharedImports?.navigationPending;
  const importState = useSyncExternalStore(attachmentImports.subscribe, attachmentImports.getSnapshot, attachmentImports.getSnapshot);
  const attaching = importState.pending?.projectId === projectId;
  const [departingAttachments, setDepartingAttachments] = useState<DepartingAttachment[]>([]);
  const removalTimers = useRef(new Set<number>());
  const attachmentMotionScope = useRef(0);
  const attachmentOrigins = useRef(new WeakMap<AttachmentSelection, { motionScope: number; trigger?: HTMLButtonElement | null; restoreFocus: boolean }>());
  const attachmentSources = useRef(new WeakMap<NativeInput, AttachmentSelection>());
  const stagedImports = useRef(new WeakSet<AttachmentSelection>());
  const [committedImports, setCommittedImports] = useState<AttachmentSelection[]>([]);
  const attachmentReceipt = useRef<string[]>([]);
  const attachmentReveal = useRef<{ sessionId: string; selector: string } | null>(null);
  const replacementFocus = useRef<{ sessionId: string; artifactId?: string; trigger: HTMLButtonElement } | null>(null);
  const [attachmentErrors, setAttachmentErrors] = useState<Record<string, string | undefined>>({});
  const attachmentErrorId = useId();
  const [attachmentPreview, setAttachmentPreview] = useState<AttachmentPreviewTarget | null>(null);
  const activeAttachmentPreview = attachmentPreview?.projectId === projectId && attachmentPreview.sessionId === selectedSessionId ? attachmentPreview : null;

  useEffect(() => { setAttachmentPreview(null); }, [projectId, selectedSessionId]);
  useLayoutEffect(() => {
    attachmentMotionScope.current++;
    attachmentReceipt.current = [];
    return () => onCancelNudge();
  }, [projectId, draftKey, tab, visible, obscured]);

  const hasDraftAttachments = Object.values(drafts).some(item => item.attachments.length > 0);
  useLayoutEffect(() => {
    attachmentImports.commitDraft(projectId, hasDraftAttachments, attachmentNavigationPending ? [] : committedImports);
    if (committedImports.length && !attachmentNavigationPending) setCommittedImports([]);
  }, [attachmentImports, attachmentNavigationPending, committedImports, hasDraftAttachments, projectId]);
  useLayoutEffect(() => () => attachmentImports.commitDraft(projectId, false), [attachmentImports, projectId]);

  const draft = drafts[draftKey] ?? { text: '', attachments: [] };
  useLayoutEffect(() => {
    const reveal = attachmentReveal.current, context = composerContextRef.current;
    if (!reveal || reveal.sessionId !== selectedSessionId || !context?.clientHeight) return;
    const target = context.querySelector(reveal.selector);
    if (!target) return;
    attachmentReveal.current = null;
    if (context.scrollHeight > context.clientHeight) {
      context.scrollTop += target.getBoundingClientRect().top - context.getBoundingClientRect().top;
    }
    const list = target.closest<HTMLElement>('.attachment-list');
    if (list && list.scrollWidth > list.clientWidth) {
      const item = target.getBoundingClientRect(), clip = list.getBoundingClientRect();
      if (item.left < clip.left) list.scrollLeft += item.left - clip.left;
      else if (item.right > clip.right) list.scrollLeft += item.right - clip.right;
    }
  }, [draft.attachments, attachmentErrors, selectedSessionId, tab, visible]);

  const tiles = draft.attachments.map(item => ({ item, departing: false }));
  for (const leaving of [...departingAttachments].sort((a, b) => a.index - b.index)) {
    if (leaving.sessionId === selectedSessionId) tiles.splice(leaving.index, 0, { item: leaving.item, departing: true });
  }
  useLayoutEffect(() => {
    setDepartingAttachments(current => current.length ? [] : current);
    const timers = removalTimers.current;
    return () => { for (const timer of timers) window.clearTimeout(timer); timers.clear(); };
  }, [projectId, selectedSessionId, tab]);
  useLayoutEffect(() => {
    const target = replacementFocus.current;
    if (!target) return;
    replacementFocus.current = null;
    if (selectedSessionId !== target.sessionId || tab !== 'conversation' || !visible ||
      (document.activeElement !== document.body && document.activeElement !== target.trigger)) return;
    const tile = target.artifactId ? composerRef.current?.querySelector(`[data-attachment-id="${CSS.escape(target.artifactId)}"]`) : null;
    const control = tile?.querySelector<HTMLButtonElement>('.attachment-preview-button, .attachment-remove-button') ?? composerRef.current?.querySelector<HTMLButtonElement>('.session-attach');
    control?.focus();
  }, [draft.attachments, selectedSessionId, tab, visible]);

  useEffect(() => {
    if (!selectedSessionId || tab !== 'conversation' || !visible || obscured || attachmentNavigationPending) return;
    for (const { selection, result } of attachmentImports.getSnapshot().receipts) {
      if (selection.projectId !== projectId || selection.sessionId !== selectedSessionId || stagedImports.current.has(selection)
        || attachmentImports.heldByReset(selection)) continue;
      stagedImports.current.add(selection);
      const origin = attachmentOrigins.current.get(selection);
      const sameView = origin?.motionScope === attachmentMotionScope.current;
      attachmentOrigins.current.delete(selection);
      if (result.type === 'cancelled') {
        const trigger = sameView && origin.trigger;
        if (trigger && origin.restoreFocus) requestAnimationFrame(() => {
          if (origin.motionScope === attachmentMotionScope.current && trigger.isConnected && !trigger.disabled
            && document.activeElement === document.body) trigger.focus({ preventScroll: true });
        });
        attachmentImports.acknowledge(projectId, [selection]);
        continue;
      }
      if (result.type === 'failed') {
        attachmentReveal.current = { sessionId: selectedSessionId, selector: '.session-attachment-error' };
        setAttachmentErrors(current => ({ ...current, [selectedSessionId]: result.reason }));
        attachmentImports.acknowledge(projectId, [selection]);
        continue;
      }
      const { input } = result;
      const { replacementId } = selection;
      if (replacementId && origin && !drafts[selectedSessionId]?.attachments.some(item => item.mixcatAttachment?.artifact_id === replacementId)) {
        attachmentImports.acknowledge(projectId, [selection]);
        continue;
      }
      if (sameView) attachmentReceipt.current.push(...input.flatMap(item => item.mixcatAttachment ? [item.mixcatAttachment.artifact_id] : []));
      if (replacementId && sameView && origin.trigger) {
        replacementFocus.current = { sessionId: selectedSessionId, trigger: origin.trigger, artifactId: input[0].mixcatAttachment?.artifact_id };
      } else {
        const artifactId = input.at(-1)?.mixcatAttachment?.artifact_id;
        attachmentReveal.current = { sessionId: selectedSessionId, selector: artifactId ? `[data-attachment-id="${CSS.escape(artifactId)}"]` : '.session-attachments' };
      }
      for (const item of input) attachmentSources.current.set(item, selection);
      setDrafts(current => {
        const previous = current[selectedSessionId] ?? { text: '', attachments: [] };
        const replacesExisting = replacementId && previous.attachments.some(item => item.mixcatAttachment?.artifact_id === replacementId);
        if (replacementId && origin && !replacesExisting) return current;
        const attachments = replacesExisting
          ? previous.attachments.flatMap(item => item.mixcatAttachment?.artifact_id === replacementId ? input : [item])
          : [...previous.attachments, ...input];
        return { ...current, [selectedSessionId]: { ...previous, attachments } };
      });
      setCommittedImports(current => [...current, selection]);
    }
  }, [attachmentImports, attachmentNavigationPending, drafts, importState, projectId, selectedSessionId, tab, visible, obscured]);

  const foregroundConversation = windowFocused && visible && tab === 'conversation' && !modalExtraOpen && !attaching && !activeAttachmentPreview;
  useLayoutEffect(() => {
    if (!foregroundConversation || !attachmentReceipt.current.length) return;
    const ids = attachmentReceipt.current;
    if (!draft.attachments.some(item => item.mixcatAttachment && ids.includes(item.mixcatAttachment.artifact_id))) return;
    attachmentReceipt.current = [];
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    if (motion.matches) return;
    const arrivals = ids.flatMap(id => {
      const tile = composerContextRef.current?.querySelector<HTMLElement>(`[data-attachment-id="${CSS.escape(id)}"]`);
      const cue = tile?.querySelector('.session-attachment-cue');
      if (!tile || !cue) return [];
      tile.dataset.arriving = '';
      const animation = cue.animate([
        { clipPath: 'inset(0 60% 0 0)', opacity: 1, offset: 0 },
        { clipPath: 'inset(0)', opacity: 1, offset: 0.5 },
        { clipPath: 'inset(0)', opacity: 0, offset: 1 },
      ], { duration: 140, easing: 'steps(2, end)' });
      animation.id = 'pixel-attachment-arrive';
      return [{ animation, tile }];
    });
    const clearArrival = () => arrivals.forEach(({ tile }) => { delete tile.dataset.arriving; });
    void Promise.allSettled(arrivals.map(({ animation }) => animation.finished)).then(clearArrival);
    const stop = () => { arrivals.forEach(({ animation }) => animation.cancel()); clearArrival(); };
    const reduce = () => { if (motion.matches) stop(); };
    motion.addEventListener('change', reduce);
    return () => { motion.removeEventListener('change', reduce); stop(); };
  }, [draft.attachments, foregroundConversation]);

  const loadPreviewImage = useCallback(async (artifactId: string) => {
    if (!selectedSessionId) throw new Error('附件所在会话已关闭。');
    try {
      const result = await readAttachmentMedia(projectId, selectedSessionId, artifactId, false);
      if (!result.mime.startsWith('image/')) throw new Error('此附件没有可用的图片预览。');
      return result.url;
    } catch (caught) {
      throw new Error(attachmentPreviewError(caught));
    }
  }, [projectId, selectedSessionId]);

  function attach(replace?: { artifactId: string; trigger: HTMLButtonElement }) {
    if (!selectedSessionId) return;
    const trigger = replace?.trigger ?? composerRef.current?.querySelector<HTMLButtonElement>('.session-attach');
    const restoreFocus = typeof document !== 'undefined' && document.activeElement === trigger;
    const selection = attachmentImports.choose({ projectId, sessionId: selectedSessionId, replacementId: replace?.artifactId }, () => {
      if (!replace) onNudgeAttach();
      return window.mixcat.chooseAttachments(projectId, selectedSessionId);
    });
    if (!selection) return;
    attachmentOrigins.current.set(selection, { motionScope: attachmentMotionScope.current, trigger, restoreFocus });
    setAttachmentErrors(current => current[selectedSessionId] ? { ...current, [selectedSessionId]: undefined } : current);
  }

  function removeAttachment(item: NativeInput, index: number) {
    const artifactId = item.mixcatAttachment?.artifact_id;
    if (artifactId && selectedSessionId) attachmentImports.cancelReplacements(projectId, selectedSessionId, [item]);
    if (artifactId && selectedSessionId && visible && !document.hidden && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const departing = { sessionId: selectedSessionId, item, index };
      setDepartingAttachments(current => [...current, departing]);
      const timer = window.setTimeout(() => {
        removalTimers.current.delete(timer);
        if (!removalTimers.current.size) setDepartingAttachments([]);
      }, attachmentPreviewMime(attachmentLabel(item)) ? 140 : 120);
      removalTimers.current.add(timer);
    }
    if (draftKey) {
      setDrafts(current => ({
        ...current,
        [draftKey]: {
          ...(current[draftKey] ?? { text: '', attachments: [] }),
          attachments: draft.attachments.filter(attachment => artifactId ? attachment.mixcatAttachment?.artifact_id !== artifactId : attachment !== item),
        },
      }));
    }
  }

  function closeAttachmentPreview() {
    const trigger = activeAttachmentPreview?.trigger;
    setAttachmentPreview(null);
    if (trigger) requestAnimationFrame(() => {
      if (trigger.isConnected && document.activeElement === document.body) trigger.focus({ preventScroll: true });
    });
  }

  return {
    attachmentImports,
    importState,
    attaching,
    hasDraftAttachments,
    attachmentSources,
    attachmentError: selectedSessionId ? attachmentErrors[selectedSessionId] : undefined,
    attachmentErrorId,
    setAttachmentErrors,
    attachmentPreview,
    setAttachmentPreview,
    activeAttachmentPreview,
    loadPreviewImage,
    tiles,
    attach,
    removeAttachment,
    closeAttachmentPreview,
  };
}
