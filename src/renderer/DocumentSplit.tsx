import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';

const minimum = 160, contentMinimum = 280, handleWidth = 6;

export function useDocumentSplit(active: boolean, sidebar: boolean) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const [widths, setWidths] = useState({ tree: 240, outline: 230 });
  const [available, setAvailable] = useState(0);
  const [minTree, setMinTree] = useState(minimum);
  function clamp(next: typeof widths, width: number, treeMinimum = minTree) {
    if (width <= 0) return next;
    const budget = width - contentMinimum - handleWidth * (sidebar ? 2 : 1);
    const outline = sidebar ? Math.max(minimum, Math.min(360, next.outline, budget - treeMinimum)) : next.outline;
    const tree = Math.max(treeMinimum, Math.min(460, next.tree, budget - (sidebar ? outline : 0)));
    return { tree, outline };
  }
  useLayoutEffect(() => {
    const element = bodyRef.current, toolbar = toolbarRef.current;
    const field = toolbar?.querySelector<HTMLElement>('.document-tree-search'), pane = toolbar?.parentElement;
    const actions = toolbar?.querySelector<HTMLElement>('.management-actions');
    if (!active || !element || !toolbar || !field || !pane || !actions) return;
    const measure = () => {
      const width = element.getBoundingClientRect().width;
      if (width <= 0) return;
      const style = getComputedStyle(toolbar);
      const searchMinimum = parseFloat(getComputedStyle(field).minWidth);
      const toolbarInsets = parseFloat(style.paddingInlineStart) + parseFloat(style.paddingInlineEnd)
        + parseFloat(style.borderInlineStartWidth) + parseFloat(style.borderInlineEndWidth);
      const treeMinimum = Math.max(minimum, Math.ceil(searchMinimum + actions.getBoundingClientRect().width
        + parseFloat(style.columnGap) + toolbarInsets + pane.offsetWidth - pane.clientWidth));
      setMinTree(treeMinimum); setAvailable(width);
      setWidths(current => {
        const next = clamp(current, width, treeMinimum);
        return next.tree === current.tree && next.outline === current.outline ? current : next;
      });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    observer.observe(toolbar);
    observer.observe(actions);
    measure();
    return () => observer.disconnect();
  }, [active, sidebar]);
  const maxTree = Math.max(minTree, Math.min(460, available ? available - contentMinimum - handleWidth * (sidebar ? 2 : 1) - (sidebar ? widths.outline : 0) : 460));
  const maxOutline = Math.max(minimum, Math.min(360, available ? available - contentMinimum - handleWidth * 2 - widths.tree : 360));
  return {
    bodyRef, toolbarRef, widths, minTree, maxTree, maxOutline,
    style: active ? { gridTemplateColumns: `${widths.tree}px ${handleWidth}px minmax(${contentMinimum}px,1fr)${sidebar ? ` ${handleWidth}px ${widths.outline}px` : ''}` } as CSSProperties : undefined,
    resize: (pane: 'tree' | 'outline', value: number) => setWidths(current => clamp({ ...current, [pane]: Math.max(pane === 'tree' ? minTree : minimum, Math.min(pane === 'tree' ? maxTree : maxOutline, value)) }, bodyRef.current?.getBoundingClientRect().width ?? 0)),
  };
}

export function DocumentSplitHandle({ label, width, min = minimum, max, reverse = false, onResize, scrollRef, toolbarRef, scrollLabel = '滚动文档目录', showScrollThumb = true, onInsetChange }: { label: string; width: number; min?: number; max: number; reverse?: boolean; onResize(width: number): void; scrollRef?: RefObject<HTMLElement | null>; toolbarRef?: RefObject<HTMLElement | null>; scrollLabel?: string; showScrollThumb?: boolean; onInsetChange?(inset: number): void }) {
  const drag = useRef<{ id: number; x: number; y: number; width: number; scroll: number; scale: number; axis: 'scroll' | 'resize' | null } | null>(null), element = useRef<HTMLDivElement>(null);
  const endRequested = useRef(false);
  const [scroll, setScroll] = useState({ inset: 0, viewport: 0, extent: 0, top: 0 });
  useLayoutEffect(() => {
    const pane = scrollRef?.current, track = element.current;
    if (!pane || !track) return;
    const update = () => {
      if (!pane.clientHeight) return;
      // Markdown previews refine their height after scrolling into view.
      if (endRequested.current) pane.scrollTop = pane.scrollHeight;
      const paneTop = pane.getBoundingClientRect().top;
      const inset = Math.max(0, (toolbarRef?.current?.getBoundingClientRect().bottom ?? paneTop) - paneTop);
      const viewport = Math.max(0, pane.clientHeight - inset), extent = Math.max(viewport, pane.scrollHeight - inset);
      const top = Math.max(0, Math.min(extent - viewport, pane.scrollTop));
      setScroll(current => current.inset === inset && current.viewport === viewport && current.extent === extent && current.top === top ? current : { inset, viewport, extent, top });
      onInsetChange?.(inset);
    };
    const resize = new ResizeObserver(update);
    const observeContent = () => { resize.disconnect(); resize.observe(pane); for (const child of pane.children) resize.observe(child); update(); };
    const mutation = new MutationObserver(observeContent);
    mutation.observe(pane, { childList: true, subtree: true, characterData: true });
    const surface = pane.parentElement, cancelEnd = () => { endRequested.current = false; };
    const inputEvents = ['pointerdown', 'wheel', 'keydown'] as const;
    for (const type of inputEvents) surface?.addEventListener(type, cancelEnd, { capture: true, passive: true });
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || !event.deltaY) return;
      event.preventDefault();
      pane.scrollTop += event.deltaY * (event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? track.clientHeight : 1);
    };
    track.addEventListener('wheel', wheel, { passive: false });
    pane.addEventListener('scroll', update, { passive: true }); observeContent();
    return () => { resize.disconnect(); mutation.disconnect(); pane.removeEventListener('scroll', update); track.removeEventListener('wheel', wheel); for (const type of inputEvents) surface?.removeEventListener(type, cancelEnd, true); };
  }, [scrollRef, toolbarRef, onInsetChange]);
  const range = scroll.extent - scroll.viewport;
  const thumbHeight = Math.min(scroll.viewport, Math.max(24, scroll.viewport * scroll.viewport / (scroll.extent || 1)));
  const travel = scroll.viewport - thumbHeight;
  const resizeAccessibility = { role: 'separator' as const, 'aria-label': label, 'aria-orientation': 'vertical' as const, 'aria-valuemin': min, 'aria-valuemax': Math.round(max), 'aria-valuenow': Math.round(width), tabIndex: 0 };
  function release() {
    const current = drag.current; drag.current = null;
    if (current && element.current?.hasPointerCapture(current.id)) element.current.releasePointerCapture(current.id);
  }
  useEffect(() => release, []);
  return <div ref={element} className="document-split-handle" {...!scrollRef && resizeAccessibility} style={scrollRef ? { marginTop: scroll.inset, minHeight: 0 } : undefined}
    onPointerDown={event => {
      if (event.button !== 0) return;
      event.preventDefault();
      const thumb = (event.target as HTMLElement).closest<HTMLElement>('[role=scrollbar]');
      (thumb ?? event.currentTarget.querySelector<HTMLElement>('[role=separator]') ?? event.currentTarget).focus({ preventScroll: true });
      drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, width, scroll: scrollRef?.current?.scrollTop ?? 0, scale: travel > 0 ? range / travel : 0, axis: thumb ? null : 'resize' };
      event.currentTarget.setPointerCapture(event.pointerId);
    }}
    onPointerMove={event => {
      const current = drag.current; if (current?.id !== event.pointerId) return;
      const dx = event.clientX - current.x, dy = event.clientY - current.y;
      if (!current.axis) { if (Math.max(Math.abs(dx), Math.abs(dy)) < 4) return; current.axis = Math.abs(dy) > Math.abs(dx) ? 'scroll' : 'resize'; }
      if (current.axis === 'scroll') {
        const pane = scrollRef?.current;
        if (pane) { const next = current.scroll + dy * current.scale; endRequested.current = next >= pane.scrollHeight - pane.clientHeight; pane.scrollTop = next; }
      }
      else onResize(current.width + dx * (reverse ? -1 : 1));
    }}
    onPointerUp={release} onPointerCancel={release} onLostPointerCapture={release}
    onKeyDown={event => {
      if ((event.target as HTMLElement).getAttribute('role') === 'scrollbar') {
        const pane = scrollRef?.current;
        if (!pane || !['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        endRequested.current = event.key === 'End';
        pane.scrollTop = event.key === 'Home' ? 0 : event.key === 'End' ? pane.scrollHeight : pane.scrollTop + (event.key === 'ArrowUp' ? -40 : event.key === 'ArrowDown' ? 40 : event.key === 'PageUp' ? -scroll.viewport : scroll.viewport);
      } else {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault(); onResize(event.key === 'Home' ? min : event.key === 'End' ? max : width + (event.key === 'ArrowRight' ? 16 : -16) * (reverse ? -1 : 1));
      }
    }}>
    {scrollRef && <div className="document-resize-hitbox" {...resizeAccessibility} />}
    {showScrollThumb && scrollRef && range > 0 && travel > 0 && <div className="document-scroll-thumb" role="scrollbar" aria-label={scrollLabel} aria-controls={scrollRef.current?.id} aria-orientation="vertical" aria-valuemin={0} aria-valuemax={range} aria-valuenow={Math.round(scroll.top)} tabIndex={0} title="上下拖动滚动内容，左右拖动调整宽度" style={{ height: thumbHeight, top: scroll.top / range * travel }} />}
  </div>;
}
