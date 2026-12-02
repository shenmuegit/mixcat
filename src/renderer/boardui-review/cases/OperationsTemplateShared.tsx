import { useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';
import { Dialog } from '../../Dialog';

export function useOperationsFade(signature: string, reducedMotion: boolean, duration: number) {
  const surface = useRef<HTMLDivElement>(null);
  const previous = useRef(signature);
  useLayoutEffect(() => {
    const changed = previous.current !== signature;
    previous.current = signature;
    if (changed && !reducedMotion) {
      const animation = surface.current?.animate([{ opacity: .68 }, { opacity: 1 }], { duration, easing: 'ease-out' });
      return () => animation?.cancel();
    }
  }, [signature, reducedMotion, duration]);
  return surface;
}

export function OperationsDetail({ title, onClose, opener, children }: {
  title: string;
  onClose(): void;
  opener: RefObject<HTMLButtonElement | null>;
  children: ReactNode;
}) {
  const heading = useRef<HTMLSpanElement>(null);
  function close() {
    onClose();
    requestAnimationFrame(() => opener.current?.focus({ preventScroll: true }));
  }
  return <Dialog title={title} className="operations-detail" titleContent={<span ref={heading} tabIndex={-1}>{title}</span>}
    initialFocus={heading} onClose={close}>{children}</Dialog>;
}
