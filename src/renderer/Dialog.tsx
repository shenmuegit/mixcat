import { useEffect, useRef, type KeyboardEventHandler, type ReactNode, type RefObject } from 'react';
import { Icon } from './Icon';

export function Dialog({ title, titleContent, headingActions, children, onClose, onKeyDown, wide = false, initialFocus, descriptionId, closeLabel = '关闭弹窗', closeDisabled = false, closedBy, className }: {
  title: string; titleContent?: ReactNode; children: ReactNode; onClose: () => void; wide?: boolean;
  headingActions?: ReactNode; onKeyDown?: KeyboardEventHandler<HTMLDialogElement>;
  initialFocus?: RefObject<HTMLElement | null>; descriptionId?: string; closeLabel?: string; closeDisabled?: boolean; className?: string;
  closedBy?: 'none' | 'closerequest' | 'any';
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal(); initialFocus?.current?.focus({ preventScroll: true });
    return () => dialog?.close();
  }, [initialFocus]);
  return <dialog {...{ closedby: closedBy }} className={['modal', wide && 'wide-modal', className].filter(Boolean).join(' ')} ref={ref}
    onCancel={event => { event.preventDefault(); if (!closeDisabled) onClose(); }} onKeyDown={onKeyDown} aria-label={title} aria-describedby={descriptionId}>
    <div className="modal-heading"><h2>{titleContent ?? title}</h2>{headingActions}<button type="button" className="icon-button dialog-close" aria-label={closeLabel}
      title={closeLabel} disabled={closeDisabled} onClick={onClose}><Icon name="close" size={16} /></button></div>
    {children}
  </dialog>;
}
