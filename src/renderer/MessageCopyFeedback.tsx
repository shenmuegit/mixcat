import { useImperativeHandle, useRef, type Ref } from 'react';
import { CopyNoticeStack, type CopyNoticeStackHandle } from './CopyNoticeStack';

export interface MessageCopyFeedbackHandle {
  copy(id: string, text: string, trigger: HTMLButtonElement): Promise<void>;
}

export function MessageCopyFeedback({ ref, foreground = true }: { ref: Ref<MessageCopyFeedbackHandle>; foreground?: boolean }) {
  const notices = useRef<CopyNoticeStackHandle>(null);
  useImperativeHandle(ref, () => ({
    async copy(id, text, trigger) {
      let failed = false;
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        failed = true;
      }
      notices.current?.announce(id, failed, trigger);
    },
  }), []);
  return <CopyNoticeStack ref={notices} foreground={foreground} />;
}
