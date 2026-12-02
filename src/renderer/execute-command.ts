import type { AppCommand, AppReply, CommandReceipt } from '../shared/types';

export type ExecuteOptions = { handleFailure: 'caller'; confirmedReceipt?: CommandReceipt };
export type Execute = (command: AppCommand, actionId?: string, options?: ExecuteOptions) => Promise<AppReply | null>;

export function commandMessage(error: unknown) {
  return (error instanceof Error ? error.message : String(error))
    .replace(/^(?:Error:\s*)?Error invoking remote method '[^']+':\s*/, '')
    .replace(/^(?:Error:\s*)+/, '');
}
