import type { ReactNode } from 'react';

export type ReviewTheme = 'light' | 'dark' | 'violet';
export type ReviewContext = { theme: ReviewTheme; reducedMotion: boolean };
export type ReviewCase = { entryId: number; caseId: string; title: string; render(context: ReviewContext): ReactNode };
