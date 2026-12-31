import { createContext, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from 'react';
import { CopyNoticeStack, createCopyNoticeDeck, type CopyNoticeDeck } from './CopyNoticeStack';

export type SessionCopyNoticeRegistry = Map<string, Map<string, CopyNoticeDeck>>;
export const SessionCopyNotices = createContext<SessionCopyNoticeRegistry | null>(null);

export function discardSessionCopyNotices(registry: SessionCopyNoticeRegistry, projectId: string, sessionId?: string) {
  const project = registry.get(projectId);
  if (!project) return;
  if (sessionId === undefined) {
    project.forEach(deck => deck.clear());
    registry.delete(projectId);
  } else {
    project.get(sessionId)?.clear();
    project.delete(sessionId);
    if (!project.size) registry.delete(projectId);
  }
}

function rememberDeck(registry: SessionCopyNoticeRegistry, projectId: string, sessionId: string, deck: CopyNoticeDeck) {
  for (const [project, scopes] of registry) {
    for (const [id, previous] of scopes) if (!previous.hasActivity()) scopes.delete(id);
    if (!scopes.size) registry.delete(project);
  }
  const project = registry.get(projectId) ?? new Map<string, CopyNoticeDeck>();
  project.set(sessionId, deck);
  registry.set(projectId, project);
}

export interface MessageCopyFeedbackHandle {
  copy(id: string, text: string, trigger: HTMLButtonElement): Promise<void>;
}

export function MessageCopyFeedback({ ref, registry, projectId, sessionId, foreground, locateTrigger, hasMessage }: {
  ref: Ref<MessageCopyFeedbackHandle>; registry: SessionCopyNoticeRegistry; projectId: string; sessionId: string; foreground: boolean;
  locateTrigger(id: string): HTMLButtonElement | null | undefined;
  hasMessage(id: string): boolean;
}) {
  const [deck] = useState(() => {
    const existing = registry.get(projectId)?.get(sessionId);
    return existing?.hasActivity() ? existing : createCopyNoticeDeck();
  });
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = foreground;
    return () => { active.current = false; };
  }, [foreground]);
  useImperativeHandle(ref, () => ({
    async copy(id, text, trigger) {
      const finish = deck.beginWrite();
      rememberDeck(registry, projectId, sessionId, deck);
      let failed = false;
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        failed = true;
      }
      finish(id, failed, trigger, active.current);
    },
  }), [deck, registry, projectId, sessionId]);
  return <CopyNoticeStack deck={deck} foreground={foreground} locateTrigger={locateTrigger} hasMessage={hasMessage} />;
}
