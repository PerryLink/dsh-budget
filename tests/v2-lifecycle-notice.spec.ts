import { describe, expect, it } from 'vitest';
import { BUDGET_LIFECYCLE_DECISION_V2, getBudgetMigrationGuidance } from '../src/v2-lifecycle-notice.js';

describe('dsh-budget v2 lifecycle notice', () => {
  it('declares single authoritative quota owner to prevent split-brain', () => {
    expect(BUDGET_LIFECYCLE_DECISION_V2.preventSplitBrain).toBe(true);
    expect(getBudgetMigrationGuidance()).toContain('split-brain');
  });
});
