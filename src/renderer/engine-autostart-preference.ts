import type { DesktopApi } from '../shared/types.js';

type AutostartApi = Pick<DesktopApi, 'getEngineAutostart' | 'setEngineAutostart'>;

export class EngineAutostartPreference {
  private pendingSave: Promise<boolean> | null = null;
  constructor(private readonly api: () => AutostartApi) {}

  async read(): Promise<boolean> {
    // A failed write still needs an independent read of the system registration.
    await this.pendingSave?.catch(() => {});
    return this.api().getEngineAutostart();
  }

  async save(enabled: boolean): Promise<boolean> {
    const operation = this.api().setEngineAutostart(enabled).then(actual => {
      if (actual !== enabled) throw new Error('系统未保存此设置，请重试。');
      return actual;
    });
    this.pendingSave = operation;
    try { return await operation; }
    finally { if (this.pendingSave === operation) this.pendingSave = null; }
  }
}
