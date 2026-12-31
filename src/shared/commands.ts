export const COMMAND_JSON_LIMIT = 1000000;
export const COMMAND_ID_LIMIT = 128;

export function isValidCommandId(id: string): boolean {
  return id.length > 0 && id.length <= COMMAND_ID_LIMIT && /^[A-Za-z0-9_-]+$/.test(id);
}
