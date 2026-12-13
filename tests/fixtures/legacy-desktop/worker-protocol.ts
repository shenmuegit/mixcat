import type { CommandEnvelope } from '../../../src/shared/types.js';

export interface CoreWorkerRequest { id: string; envelope?: CommandEnvelope; inspectId?: string; unopenedLoginId?: string; shutdown?: boolean; retryShutdown?: boolean; systemEvent?: 'power-resume'; }
