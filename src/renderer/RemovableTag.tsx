import type { ReactNode } from 'react';
import { Icon } from './Icon';

export function RemovableTag({ children, removeLabel, title, onRemove }: {
  children: ReactNode; removeLabel: string; title?: string; onRemove(): void;
}) {
  return <span className="removable-tag" title={title}>
    <span className="removable-tag-text">{children}</span>
    <button type="button" className="removable-tag-button" aria-label={removeLabel} onClick={onRemove}><Icon name="close" size={12} /></button>
  </span>;
}
