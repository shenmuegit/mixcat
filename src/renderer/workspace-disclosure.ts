import type { KeyboardEvent } from 'react';

export function toggleDisclosureWithSpace(event: KeyboardEvent<HTMLElement>) {
  if (event.key !== ' ' || event.target !== event.currentTarget || event.defaultPrevented) return;
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing) return;
  event.preventDefault();
  if (!event.repeat) event.currentTarget.click();
}
