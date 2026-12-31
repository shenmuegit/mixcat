export interface PanelBounds { x: number; y: number; width: number; height: number; }
export type PanelTarget = { type: 'url'; url: string } | { type: 'file'; path: string };
export interface SessionPanel {
  id: string; projectId: string; sessionId: string; kind: 'browser' | 'file'; title: string;
  url?: string; path?: string; loading: boolean; error?: string; canGoBack: boolean; canGoForward: boolean;
}
export interface PanelSnapshot { projectId: string; sessionId: string; panels: SessionPanel[]; activePanelId: string | null; generation?: number; revision: number; }
type PanelScope = { projectId: string; sessionId: string };
export type PanelCommand = PanelScope & (
  | { type: 'list' }
  | { type: 'bind' }
  | { type: 'open'; target: PanelTarget; title?: string }
  | { type: 'activate' | 'close'; panelId: string }
  | { type: 'navigate'; panelId: string; action?: 'back' | 'forward' | 'reload'; url?: string }
  | { type: 'layout'; generation: number; bounds: PanelBounds | null }
);
