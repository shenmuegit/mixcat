export function allowedLoginUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password && !url.port && ['auth.openai.com', 'auth0.openai.com', 'chatgpt.com', 'openai.com'].includes(url.hostname); }
  catch { return false; }
}

export async function openAccountLoginUrl(url: string, open: (url: string) => Promise<void>, discardUnopened: () => Promise<unknown>) {
  const allowed = allowedLoginUrl(url);
  if (allowed) {
    try { await open(url); return; }
    catch { /* The browser did not accept the authorization page. */ }
  }
  await discardUnopened();
  throw new Error(allowed ? '无法打开 Codex 授权页面，请重试。' : 'Codex 返回了不受支持的登录地址。');
}

export function panelUrl(value: unknown): string {
  if (typeof value !== 'string' || value.length > 16384) throw new Error('网页地址不正确。');
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('面板仅支持不含账号密码的 HTTP 或 HTTPS 地址。');
  return url.href;
}
export function panelGeneration(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new Error('面板显示代次不正确。');
  return value;
}

export function panelBounds(value: unknown, size: { width: number; height: number }): { x: number; y: number; width: number; height: number } | null {
  if (value === null) return null;
  const bounds = value as Record<string, unknown>;
  if (!bounds || ['x', 'y', 'width', 'height'].some(key => typeof bounds[key] !== 'number' || !Number.isFinite(bounds[key]) || Number(bounds[key]) < 0)) throw new Error('面板显示范围不正确。');
  const x = Math.min(Math.round(Number(bounds.x)), size.width), y = Math.min(Math.round(Number(bounds.y)), size.height);
  return { x, y, width: Math.min(Math.round(Number(bounds.width)), size.width - x), height: Math.min(Math.round(Number(bounds.height)), size.height - y) };
}
