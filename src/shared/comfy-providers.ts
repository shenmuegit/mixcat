import type { ProviderProfile } from './comfy.js';

export interface ProviderInput {
  id?: string; name: string; protocol: ProviderProfile['protocol']; baseUrl: string;
  models: ProviderProfile['models']; videoApi?: 'v1' | 'v2'; key?: string; allowInsecureHttp?: boolean;
}
export type ProviderSettingsRequest = { projectId: string } & (
  | { op: 'list' }
  | { op: 'save'; input: ProviderInput; expectedRevision: number }
  | { op: 'restore'; id: string; expectedRevision: number; credentialRevision: number;
      protocol: ProviderProfile['protocol']; baseUrl: string; key: string; allowInsecureHttp: boolean }
  | { op: 'remove'; id: string; expectedRevision: number }
);
export type ProviderSettingsReply = ProviderProfile[];

export function providerSaveRequest(projectId: string, selected: ProviderProfile | undefined, draft: ProviderInput, key: string): ProviderSettingsRequest {
  if (selected?.configured === false) {
    if (!key) throw Error('请填写原连接的 API Key。');
    const allowInsecureHttp = draft.allowInsecureHttp === true;
    if (selected.baseUrl.startsWith('http:') && !allowInsecureHttp) throw Error('使用 HTTP 连接需要明确确认。');
    return {
      projectId, op: 'restore', id: selected.id, expectedRevision: selected.revision,
      credentialRevision: selected.credentialRevision, protocol: selected.protocol, baseUrl: selected.baseUrl,
      key, allowInsecureHttp,
    };
  }
  return { projectId, op: 'save', input: { ...draft, key: key || undefined }, expectedRevision: selected?.revision ?? 0 };
}
