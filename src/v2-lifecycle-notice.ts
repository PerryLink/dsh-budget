export const BUDGET_LIFECYCLE_DECISION_V2 = {
  package: 'dsh-budget',
  status: 'frozen-consolidating',
  singleAuthoritativeQuotaOwner: 'dsh-cost-meter',
  readonlyTelemetryConsumers: ['dsh-observe', 'dsh-fast'],
  preventSplitBrain: true,
} as const;

export function getBudgetMigrationGuidance(): string {
  return 'dsh-budget is feature-frozen under v2.0; enforce single authoritative quota ownership to avoid split-brain writes with dsh-observe and dsh-fast.';
}
