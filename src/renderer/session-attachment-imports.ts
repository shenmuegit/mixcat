import { createContext } from 'react';
import type { AppCommand, CommandReceipt, NativeInput } from '../shared/types';

type AttachmentRequest = { projectId: string; sessionId: string; replacementId?: string };
export type AttachmentSelection = AttachmentRequest & { sequence: number };
type AttachmentResult = { type: 'imported'; input: NativeInput[] } | { type: 'failed'; reason: string } | { type: 'cancelled' };
type AttachmentReceipt = { selection: AttachmentSelection; result: AttachmentResult };
type AttachmentState = { pending?: AttachmentSelection; receipts: readonly AttachmentReceipt[] };

export class SessionAttachmentImports {
  private state: AttachmentState = { receipts: [] };
  private readonly listeners = new Set<() => void>();
  private readonly dirtyProjects = new Set<string>();
  private readonly attachmentDrafts = new Set<string>();
  private readonly reportedUnsaved = new Set<string>();
  private readonly resets = new Map<string, { id: string; throughSelection: number }>();
  private sequence = 0;
  private discardPending = false;

  constructor(private readonly reportUnsaved?: (projectId: string, dirty: boolean) => void) {}

  get latestSelection() { return this.sequence; }
  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  choose(request: AttachmentRequest, select: () => Promise<NativeInput[]>): AttachmentSelection | undefined {
    if (this.state.pending) return;
    const pending = { ...request, sequence: ++this.sequence };
    this.publish({ pending, receipts: this.state.receipts }, pending.projectId);
    void this.finish(pending, select);
    return pending;
  }

  commitDraft(projectId: string, hasAttachments: boolean, received: readonly AttachmentSelection[] = []) {
    // Keep the receipt authoritative until the attachment draft commits.
    if (hasAttachments) this.attachmentDrafts.add(projectId);
    else this.attachmentDrafts.delete(projectId);
    this.acknowledge(projectId, received);
  }

  acknowledge(projectId: string, received: readonly AttachmentSelection[]) {
    const receipts = this.state.receipts.filter(receipt => !received.includes(receipt.selection));
    if (receipts.length !== this.state.receipts.length) this.publish({ ...this.state, receipts }, projectId);
    else this.syncUnsaved(projectId);
  }

  beforeCommand(command: AppCommand, id: string, confirmedReceipt = false) {
    if (command.type === 'reset_sessions' && !confirmedReceipt) this.beginReset(command.projectId, id);
  }

  afterCommand(command: AppCommand, id: string) {
    if (command.type === 'reset_sessions') this.finishReset(command.projectId, id, true);
    if (command.type === 'delete_project') this.discardProject(command.projectId);
    if (command.type === 'delete_session') this.discard(command.projectId, command.sessionId);
  }

  beginReset(projectId: string, id: string) {
    if (this.resets.get(projectId)?.id === id) return;
    this.resets.set(projectId, { id, throughSelection: this.sequence });
  }

  resetReceiptId(projectId: string) { return this.resets.get(projectId)?.id; }

  heldByReset(selection: AttachmentSelection) {
    const reset = this.resets.get(selection.projectId);
    return !!reset && selection.sequence <= reset.throughSelection;
  }

  readResetReceipt(projectId: string, receipt: CommandReceipt | null | undefined) {
    if (receipt?.status === 'succeeded' && receipt.result) this.finishReset(projectId, receipt.id, true);
    if (receipt?.status === 'failed' || receipt?.status === 'cancelled') this.finishReset(projectId, receipt.id, false);
  }

  finishReset(projectId: string, id: string, succeeded: boolean) {
    const reset = this.resets.get(projectId);
    if (reset?.id !== id) return;
    this.resets.delete(projectId);
    if (succeeded) this.discard(projectId, undefined, reset.throughSelection);
    else this.publish({ ...this.state }, projectId);
  }

  discardProject(projectId: string) {
    this.resets.delete(projectId);
    this.discard(projectId);
  }

  discard(projectId: string, sessionId?: string, throughSelection = this.sequence) {
    this.discardMatching(projectId, selection => (sessionId === undefined || selection.sessionId === sessionId)
      && selection.sequence <= throughSelection);
  }

  cancelReplacements(projectId: string, sessionId: string, attachments: readonly NativeInput[]) {
    const artifactIds = new Set(attachments.flatMap(item => item.mixcatAttachment ? [item.mixcatAttachment.artifact_id] : []));
    if (!artifactIds.size) return [];
    return this.discardMatching(projectId, selection => selection.sessionId === sessionId
      && selection.replacementId !== undefined && artifactIds.has(selection.replacementId));
  }

  private discardMatching(projectId: string, matchesScope: (selection: AttachmentSelection) => boolean) {
    const matches = (selection: AttachmentSelection) => selection.projectId === projectId && matchesScope(selection);
    const { pending, receipts } = this.state;
    const discarded: AttachmentSelection[] = [];
    if (pending && matches(pending)) {
      this.discardPending = true;
      discarded.push(pending);
    }
    const kept = receipts.filter(({ selection }) => {
      if (!matches(selection)) return true;
      discarded.push(selection);
      return false;
    });
    if (kept.length !== receipts.length) this.publish({ pending, receipts: kept }, projectId);
    else this.syncUnsaved(projectId);
    return discarded;
  }

  setDraftDirty(projectId: string, dirty: boolean) {
    if (dirty) this.dirtyProjects.add(projectId);
    else this.dirtyProjects.delete(projectId);
    this.syncUnsaved(projectId);
  }

  private async finish(selection: AttachmentSelection, select: () => Promise<NativeInput[]>) {
    let result: AttachmentResult;
    try {
      const input = await select();
      result = input.length ? { type: 'imported', input } : { type: 'cancelled' };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const reason = detail.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '');
      result = { type: 'failed', reason: reason || '请重新选择附件。' };
    }
    const receipts = this.discardPending ? this.state.receipts : [...this.state.receipts, { selection, result }];
    this.discardPending = false;
    this.publish({ receipts }, selection.projectId);
  }

  private publish(state: AttachmentState, projectId: string) {
    this.state = state;
    this.syncUnsaved(projectId);
    for (const listener of this.listeners) listener();
  }

  private syncUnsaved(projectId: string) {
    if (!this.reportUnsaved) return;
    const dirty = this.dirtyProjects.has(projectId) || this.attachmentDrafts.has(projectId) || (!this.discardPending && this.state.pending?.projectId === projectId)
      || this.state.receipts.some(receipt => receipt.selection.projectId === projectId && receipt.result.type === 'imported');
    if (dirty === this.reportedUnsaved.has(projectId)) return;
    if (dirty) this.reportedUnsaved.add(projectId);
    else this.reportedUnsaved.delete(projectId);
    this.reportUnsaved(projectId, dirty);
  }
}

export const SessionAttachmentContext = createContext<{ imports: SessionAttachmentImports; navigationPending: boolean } | null>(null);
