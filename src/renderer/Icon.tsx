export function MixcatMark() {
  return <svg className="pixel-cat" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M1 1h4v2h6V1h4v11h-2v2H3v-2H1V1Zm3 5v4h2V6H4Zm6 0v4h2V6h-2ZM6 11v2h4v-2H6Z" fill="currentColor" />
  </svg>;
}

export function Icon({ name, size = 18, strokeWidth = 1.8 }: { name: 'plus' | 'minus' | 'arrow' | 'back' | 'close' | 'folder' | 'play' | 'nodes' | 'check' | 'feed' | 'note' | 'book' | 'canvas' | 'panel' | 'chevron' | 'chevronDown' | 'bolt' | 'reset' | 'terminal' | 'search' | 'settings' | 'alert' | 'more' | 'sun' | 'moon' | 'sparkles' | 'copy' | 'account'; size?: number; strokeWidth?: number }) {
  const paths = { plus: 'M12 5v14M5 12h14', minus: 'M5 12h14', arrow: 'M5 12h14m-6-6 6 6-6 6', back: 'M19 12H5m6-6-6 6 6 6', close: 'm6 6 12 12M18 6 6 18', folder: 'M3 6h7l2 3h9v11H3V6Z', play: 'm8 5 11 7-11 7V5Z', nodes: 'M3 4h6v6H3zM15 14h6v6h-6zM6 10v7h9M9 7h9v7', check: 'm5 12 4 4L19 6', alert: 'M12 8v4m0 4h.01M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z',
    settings: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM9 3h6l1 3 3 1 2 5-2 5-3 1-1 3H9l-1-3-3-1-2-5 2-5 3-1 1-3Z',
    more: 'M5 12h.01M12 12h.01M19 12h.01',
    account: 'M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM4 21v-2a5 5 0 0 1 5-5h6a5 5 0 0 1 5 5v2',
    copy: 'M7 16H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v1M11 9h7a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-7a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2Z',
    chevronDown: 'm6 9 6 6 6-6',
    sun: 'M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5m-7 3a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z',
    moon: 'M20.6 15.4A9 9 0 0 1 8.6 3.4a9 9 0 1 0 12 12Z',
    sparkles: 'M10 3l1.8 5.2L17 10l-5.2 1.8L10 17l-1.8-5.2L3 10l5.2-1.8L10 3Zm8 11v6m-3-3h6',
    feed: 'M4 4h13v16H4V4ZM17 8h3v10a2 2 0 0 1-2 2H6M7 7h7v4H7V7ZM7 14h7M7 17h7',
    note: 'M12 4H4v16h16v-8M17 3l4 4-10 10-5 1 1-5L17 3ZM15 5l4 4',
    book: 'M12 5C9 3 6 3 3 4v15c3-1 6-1 9 1 3-2 6-2 9-1V4c-3-1-6-1-9 1ZM12 5v15',
    panel: 'M3 5h18v14H3zM14 5v14',
    canvas: 'M3 4h18v16H3V4ZM7 16l4-5 3 3 3-4M7 8h.01', chevron: 'm9 6 6 6-6 6', bolt: 'm13 2-9 12h7l-1 8 10-13h-7l1-7Z', reset: 'M3 4v5h5M3.8 9a9 9 0 1 1 .6 8', terminal: 'M3 3h18v18H3V3Zm4 5 4 4-4 4m6 0h4', search: 'M16 16l5 5M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0' };
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>;
}
