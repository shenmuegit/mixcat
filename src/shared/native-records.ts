const planStatuses = ['pending', 'inProgress', 'completed', 'failed', 'unknown'] as const;
export type PlanStepStatus = typeof planStatuses[number];
export interface PlanStep { step: string; status: PlanStepStatus; reason?: string; }
export interface PlanStepReceipt extends PlanStep { observedAt: string; }

export function fields(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function recordError(value: unknown) {
  const text = typeof value === 'string' ? value : fields(value)?.message;
  return typeof text === 'string' && text.trim() ? text.trim() : undefined;
}

export function readPlanSteps(value: unknown): PlanStep[] | null {
  if (!Array.isArray(value)) return null;
  const steps = value.flatMap((item: unknown): PlanStep[] => {
    const row = fields(item);
    if (!row || typeof row.step !== 'string' || !row.step.trim()) return [];
    const status = row.status === 'error' ? 'failed' : planStatuses.includes(row.status as PlanStepStatus)
      ? row.status as PlanStepStatus : 'unknown';
    const reason = status === 'failed' ? recordError(row.error ?? row.reason) : undefined;
    return [{ step: row.step, status, ...(reason ? { reason } : {}) }];
  });
  return steps.length ? steps : null;
}

export function planStepKey({ step, status, reason }: PlanStep) {
  return JSON.stringify([step, status, reason]);
}
