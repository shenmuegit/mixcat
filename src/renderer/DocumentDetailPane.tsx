import { type FormEvent, type RefObject } from 'react';
import {
  itemNumber,
  parseItemReference,
  type ItemDetail,
  type ItemMutation,
  type ItemSummary,
  type ProjectItem,
} from '../shared/project-items';
import { Dialog } from './Dialog';
import { createDocumentMedia } from './document-media';
import { DocumentEditorPane } from './DocumentEditorPane';
import type { Execute } from './execute-command';
import { ImportantNotice } from './ImportantNotices';
import {
  hasDraftChanges,
  isNewIssueId,
  ItemRelationsSection,
  ReferenceAction,
  type ItemDraft,
} from './IssueDetailPanel';
import { LinkAction } from './LinkAction';
import { PathBreadcrumb } from './PathBreadcrumb';
import { itemKinds, itemStatuses, markdownHeadings, ProjectMarkdown, type OpenProjectReference } from './ProjectMarkdown';
import { ReadingFailure, ReadingPlaceholder } from './ReadingFeedback';

export interface DocumentSaveFailure {
  message: string;
  time: string;
  locationError?: string;
}

export interface DocumentDetailPaneProps {
  projectId: string;
  selectedId: string | null;
  items: readonly ItemSummary[];
  draft?: ItemDraft;
  documentItem?: ProjectItem;
  fresh: ItemDetail | null;
  readFailure?: { id: string; message: string };
  documentSaveFailure?: DocumentSaveFailure;
  documentStatus?: string;
  documentPath: { id: string; label: string; open(): void }[];
  readableDocument: boolean;
  readingDocument: boolean;
  documentEditing: boolean;
  sidebar: boolean;
  pending: boolean;
  savingDocumentNow: boolean;
  mediaPending: boolean;
  canManage: boolean;
  conflicted: boolean;
  deleteTarget: string | null;
  deleteError: string;
  headingPrefix: string;
  media: ReturnType<typeof createDocumentMedia>;
  documentToolbarRef: RefObject<HTMLDivElement | null>;
  execute: Execute;
  onRetryRead(id: string): void;
  onRevealRootFolder(): void;
  onToggleEditing(): void;
  onToggleSidebar(): void;
  onLocateEditor(id: string): void;
  onSave(event?: FormEvent): void;
  onEdit(patch: Partial<ProjectItem>): void;
  onPathChange(id: string, path: string): void;
  onAcceptConflictBaseline(id: string, fresh: ItemDetail): void;
  onDiscardChanges(id: string, fresh: ItemDetail): void;
  onRequestDelete(id: string): void;
  onCloseDelete(): void;
  onMutate(input: Omit<ItemMutation, 'request_id'>): Promise<ItemDetail | null>;
  onOpenReference: OpenProjectReference;
  onPendingMediaChange?(pending: boolean): void;
}

export function DocumentDetailPane({
  projectId,
  selectedId,
  items,
  draft,
  documentItem,
  fresh,
  readFailure,
  documentSaveFailure,
  documentStatus,
  documentPath,
  readableDocument,
  readingDocument,
  documentEditing,
  sidebar,
  pending,
  savingDocumentNow,
  mediaPending,
  canManage,
  conflicted,
  deleteTarget,
  deleteError,
  headingPrefix,
  media,
  documentToolbarRef,
  execute,
  onRetryRead,
  onRevealRootFolder,
  onToggleEditing,
  onToggleSidebar,
  onLocateEditor,
  onSave,
  onEdit,
  onPathChange,
  onAcceptConflictBaseline,
  onDiscardChanges,
  onRequestDelete,
  onCloseDelete,
  onMutate,
  onOpenReference,
  onPendingMediaChange,
}: DocumentDetailPaneProps) {
  const readFeedback = readFailure && {
    message: documentSaveFailure && documentSaveFailure.message !== readFailure.message
      ? `${readFailure.message} · ${documentSaveFailure.message}`
      : readFailure.message,
    retryLabel: '重试读取文档',
    onRetry: () => onRetryRead(readFailure.id),
  };

  return <>
    <div ref={documentToolbarRef} className="item-detail-heading" aria-hidden={!documentItem} style={documentItem ? undefined : { visibility: 'hidden' }}>
      {documentItem && !documentItem.deletedAt && (
        <PathBreadcrumb key={documentItem.id} label="文档路径" root={{ id: 'docs', label: '项目文档', open: onRevealRootFolder }} ancestors={documentPath} current={documentItem.title} />
      )}
      <span>{readFeedback && readableDocument && !documentItem?.deletedAt ? <ReadingFailure compact {...readFeedback} /> : documentStatus}</span>
      <div className="document-toolbar-actions">
        {!documentItem?.deletedAt && (
          <button type="button" className="text-button" disabled={!readableDocument || pending || documentItem?.archived || conflicted} onClick={onToggleEditing}>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
              <path d={documentEditing ? 'M3 5h7l2 2 2-2h7v15h-7l-2 2-2-2H3z M12 7v15' : 'm4 17-1 4 4-1L21 6l-3-3z M15 6l3 3'} />
            </svg>
            {documentEditing ? '阅读' : '编辑'}
          </button>
        )}
        <button type="button" className="text-button" disabled={!documentItem} aria-expanded={sidebar} onClick={onToggleSidebar}>
          {sidebar ? '收起大纲与引用' : '展开大纲与引用'}
        </button>
      </div>
      {documentItem && documentSaveFailure && documentEditing && !conflicted && !readFailure && (
        <ImportantNotice key={documentItem.id} kind="document" title={documentItem.title} time={documentSaveFailure.time} detail={documentSaveFailure.message} locationError={documentSaveFailure.locationError} onLocate={() => onLocateEditor(documentItem.id)}>
          <button type="button" className="button secondary compact" disabled={pending || mediaPending} onClick={() => onSave()}>重试保存</button>
        </ImportantNotice>
      )}
    </div>
    {readFeedback && !readableDocument && <ReadingFailure {...readFeedback} />}

    {!documentItem ? (
      selectedId
        ? (readingDocument && <ReadingPlaceholder kind="document" />)
        : <div className="management-placeholder"><h2>选择或新建文档</h2><p>在正文中输入 @，连接项目中的工作与资料。</p></div>
    ) : (
      <>
        {conflicted && fresh && (
          <section className="draft-conflict" role="alert">
            <strong>内容已有新版本，当前输入仍在窗口中</strong>
            {documentSaveFailure && !readFailure && <p>{documentSaveFailure.message}</p>}
            <details><summary>比较最新内容：{fresh.item.title} · {itemStatuses[fresh.item.status]}</summary><ProjectMarkdown text={`${fresh.item.body}\n\n${fresh.item.acceptance}`} /></details>
            <button type="button" className="button secondary" onClick={() => onAcceptConflictBaseline(documentItem.id, fresh)}>
              已手动合并，更新保存基线
            </button>
          </section>
        )}
        {documentItem.deletedAt && (
          <section className="management-placeholder">
            <h2>{documentItem.title}</h2>
            <p>{documentItem.path}</p>
            <p>删除于 <time dateTime={documentItem.deletedAt}>{new Date(documentItem.deletedAt).toLocaleString()}</time></p>
          </section>
        )}
        {!documentItem.deletedAt && draft && (
          <form className="management-form document-form" key={documentItem.id} onSubmit={event => onSave(event)}>
            {readableDocument && (
              <DocumentEditorPane
                identity={`project:${projectId}:${documentItem.id}`}
                title={documentItem.title}
                content={documentItem.body}
                editing={documentEditing}
                disabled={(pending && !savingDocumentNow) || documentItem.archived}
                onTitleChange={title => onEdit({ title })}
                onContentChange={body => onEdit({ body })}
                headingPrefix={headingPrefix}
                referenceProjectId={projectId}
                referenceDocumentId={documentItem.id}
                referenceExecute={execute}
                renderLink={(href, children) => {
                  const reference = parseItemReference(href);
                  if (!reference || reference.projectId !== projectId) return <span className="unresolved-reference" title="该引用属于其他项目或当前环境无法打开">{children}</span>;
                  const target = items.find(candidate => candidate.id === reference.id && candidate.kind === reference.kind);
                  const title = target ? `${itemKinds[target.kind]} · ${target.deletedAt ? '已删除' : target.archived ? '已归档' : itemStatuses[target.status]}` : '查看引用；目标可能尚未加载或已缺失';
                  const label = <>{target ? `@${itemNumber(target)} ${target.title}` : children}{target?.deletedAt ? '（已删除）' : target?.archived ? '（归档）' : ''}</>;
                  return <ReferenceAction key={`${reference.kind}:${reference.id}`} reference={reference} title={title} presentation={documentEditing ? 'editing' : 'reading'} onOpen={onOpenReference}>{label}</ReferenceAction>;
                }}
                onPasteImage={media.importImages}
                onInsertMedia={media.importMedia}
                onPendingMediaChange={onPendingMediaChange}
                resolveResource={media.resolveResource}
              />
            )}
            <details className="document-file-operations">
              <summary>文件操作</summary>
              <label>
                项目内路径
                <div className="document-path-control">
                  <input aria-label="文档路径" disabled={pending || documentItem.archived} value={draft.path} onChange={event => onPathChange(documentItem.id, event.target.value)} />
                  <button type="button" className="button secondary" disabled={!canManage || !draft.path || draft.path === documentItem.path} onClick={() => void onMutate({ operation: fresh?.error ? 'relink' : 'move', id: documentItem.id, expected_revision: fresh?.error ? fresh.item.revision : documentItem.revision, expected_hash: fresh?.error ? fresh.hash : draft.hash, path: draft.path })}>
                    {fresh?.error ? '重新关联' : '移动文件'}
                  </button>
                </div>
              </label>
            </details>
            {documentEditing && hasDraftChanges(draft) && (
              <button type="button" className="text-button" disabled={pending} onClick={() => {
                if (!fresh || !window.confirm('放弃未保存的更改并载入最新内容？')) return;
                onDiscardChanges(documentItem.id, fresh);
              }}>放弃更改</button>
            )}
          </form>
        )}
        {!isNewIssueId(documentItem.id) && !documentItem.deletedAt && draft && (
          <div className="item-archive document-lifecycle">
            {documentItem.archived
              ? <button type="button" className="button secondary" disabled={!canManage || conflicted} onClick={() => void onMutate({ operation: 'restore', id: documentItem.id, expected_revision: documentItem.revision })}>取消归档</button>
              : <button type="button" className="text-button danger-button" disabled={!canManage || conflicted || draft.path !== documentItem.path} onClick={() => onRequestDelete(documentItem.id)}>删除文档</button>}
            {!documentItem.archived && deleteTarget === documentItem.id && fresh && (
              <Dialog title="确认删除文档" onClose={onCloseDelete}>
                <p>永久删除「{documentItem.title}」及其文件？</p><p>{documentItem.path}</p><p>已有引用仍可查看删除记录。</p>
                {(fresh.error || deleteError) && <p className="inline-error" role="alert">{fresh.error || deleteError}</p>}
                <div className="modal-actions">
                  <button type="button" className="button secondary" disabled={pending} onClick={onCloseDelete}>取消</button>
                  <button type="button" className="button secondary danger-button" disabled={!canManage || conflicted || draft.path !== documentItem.path || !!fresh.error} onClick={async () => {
                    if (await onMutate({ operation: 'delete', id: documentItem.id, expected_revision: documentItem.revision, expected_hash: draft.hash })) onCloseDelete();
                  }}>确认删除</button>
                </div>
              </Dialog>
            )}
          </div>
        )}
      </>
    )}
  </>;
}

export function DocumentOutlineSidebar({
  projectId,
  items,
  fresh,
  documentBody,
  headingPrefix,
  readableDocument,
  readingDocument,
  contentInset,
  onOpen,
  onLocate,
}: {
  projectId: string;
  items: readonly ItemSummary[];
  fresh: ItemDetail | null;
  documentBody?: string;
  headingPrefix: string;
  readableDocument: boolean;
  readingDocument: boolean;
  contentInset: number;
  onOpen: OpenProjectReference;
  onLocate(taskId: string | undefined, messageId?: string, sessionId?: string): void;
}) {
  const headings = documentBody !== undefined ? markdownHeadings(documentBody, headingPrefix) : [];
  return (
    <aside className="document-sidebar" aria-label="大纲与引用" aria-busy={readingDocument || undefined} style={{ marginTop: contentInset }}>
      <h2>大纲</h2>
      {readableDocument && (headings.length ? (
        <nav aria-label="文档大纲">
          {headings.map(heading => (
            <LinkAction key={heading.id} style={{ paddingInlineStart: 4 + (heading.depth - 1) * 10 }} onClick={() => { const target = document.getElementById(heading.id); target?.scrollIntoView({ block: 'start' }); target?.focus({ preventScroll: true }); }}>
              {heading.text}
            </LinkAction>
          ))}
        </nav>
      ) : <p>当前文档没有标题</p>)}
      {(fresh || readableDocument) && (
        <ItemRelationsSection projectId={projectId} items={items} fresh={fresh} onOpen={onOpen} onLocate={onLocate} />
      )}
    </aside>
  );
}
