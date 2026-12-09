/**
 * Aggregator accounting: per-session/day/month buckets, model attribution,
 * latency windows, and the blocked-scope registry. Pure logic — no harness.
 *
 * @module dsh-budget/test/aggregate.spec
 */

import { describe, expect, it } from 'vitest'
import { resolveConfig } from '../src/config.ts'
import { BudgetAggregator, dayKey, monthKey } from '../src/aggregate/usage.ts'
import { BUILTIN_PRICES, mergePrices, priceFor } from '../src/estimate/prices.ts'

/** A fixed clock so day/month keys are stable across runs. */
const FIXED_NOW = Date.parse('2026-08-16T12:00:00Z')

function makeAggregator(): BudgetAggregator {
  return new BudgetAggregator(resolveConfig({}), () => FIXED_NOW)
}

describe('BudgetAggregator', () => {
  it('accumulates one usage record into session/day/month buckets', () => {
    const aggregator = makeAggregator()
    aggregator.setAttribution('deepseek', 'deepseek-chat')
    aggregator.recordUsage('s1', { inputTokens: 500_000, outputTokens: 100_000 })
    expect(aggregator.sessionUsage('s1').inputTokens).toBe(500_000)
    expect(aggregator.todayUsage().outputTokens).toBe(100_000)
    expect(aggregator.monthUsage().inputTokens).toBe(500_000)
  })

  it('prices usage through the built-in table', () => {
    const aggregator = makeAggregator()
    aggregator.setAttribution('deepseek', 'deepseek-chat')
    aggregator.recordUsage('s1', { inputTokens: 1_000_000, outputTokens: 0 })
    expect(aggregator.sessionUsage('s1').costUsd).toBeCloseTo(0.27)
  })

  it('treats an unknown model as an unpriced signal (no fabricated cost, warn-once)', () => {
    const warnings: Array<[string, string]> = []
    const aggregator = new BudgetAggregator(resolveConfig({}), () => FIXED_NOW, (provider, model) => {
      warnings.push([provider, model])
    })
    aggregator.setAttribution('acme', 'unknown-model')
    aggregator.recordUsage('s1', { inputTokens: 1_000_000, outputTokens: 0 })
    expect(aggregator.sessionUsage('s1').costUsd).toBe(0)
    const line = aggregator.modelUsage().find(entry => entry.model === 'unknown-model')
    expect(line?.priced).toBe(false)
    expect(warnings).toEqual([['acme', 'unknown-model']])
    // Second record of the same model must not warn again (dedupe).
    aggregator.recordUsage('s1', { inputTokens: 1, outputTokens: 0 })
    expect(warnings).toHaveLength(1)
  })

  it('honours an explicitly priced defaultPrice for unknown models', () => {
    const aggregator = new BudgetAggregator(resolveConfig({ defaultPrice: { input: 1.0, output: 3.0, priced: true } }), () => FIXED_NOW)
    aggregator.setAttribution('acme', 'unknown-model')
    aggregator.recordUsage('s1', { inputTokens: 1_000_000, outputTokens: 0 })
    expect(aggregator.sessionUsage('s1').costUsd).toBeCloseTo(1.0)
  })

  it('prices an unknown model as 1.0/3.0 per 1M when defaultPrice is explicitly priced', () => {
    const aggregator = new BudgetAggregator(resolveConfig({ defaultPrice: { input: 1.0, output: 3.0, priced: true } }), () => FIXED_NOW)
    aggregator.setAttribution('acme', 'unknown-model')
    aggregator.recordUsage('s1', { inputTokens: 1_000_000, outputTokens: 1_000_000 })
    expect(aggregator.sessionUsage('s1').costUsd).toBeCloseTo(4.0)
    expect(aggregator.modelUsage()[0]?.priced).toBe(true)
  })

  it('keeps concurrent sessions attributed to their own model', () => {
    const aggregator = makeAggregator()
    // Interleaved headers: the second header must not re-price the first session.
    aggregator.setAttribution('deepseek', 'deepseek-chat', 'A')
    aggregator.setAttribution('deepseek', 'deepseek-reasoner', 'B')
    aggregator.recordUsage('A', { inputTokens: 1_000_000, outputTokens: 1_000_000 })
    aggregator.recordUsage('B', { inputTokens: 1_000_000, outputTokens: 1_000_000 })
    // deepseek-chat: 0.27 + 1.10 = 1.37; deepseek-reasoner: 0.55 + 2.19 = 2.74.
    expect(aggregator.sessionUsage('A').costUsd).toBeCloseTo(1.37)
    expect(aggregator.sessionUsage('B').costUsd).toBeCloseTo(2.74)
    const chat = aggregator.modelUsage().find(entry => entry.model === 'deepseek-chat')
    expect(chat?.costUsd).toBeCloseTo(1.37)
    expect(chat?.provider).toBe('deepseek')
  })

  it('prefers the usage event attribution over the latest header', () => {
    const aggregator = makeAggregator()
    aggregator.setAttribution('deepseek', 'deepseek-reasoner', 'A')
    aggregator.setAttribution('deepseek', 'deepseek-reasoner', 'B')
    aggregator.recordUsage('A', { inputTokens: 1_000_000, outputTokens: 1_000_000 }, { provider: 'deepseek', model: 'deepseek-chat' })
    expect(aggregator.sessionUsage('A').costUsd).toBeCloseTo(1.37)
    // The explicit event attribution prices the record but leaves the header map intact.
    expect(aggregator.attribution('A').model).toBe('deepseek-reasoner')
    expect(aggregator.attribution('B').model).toBe('deepseek-reasoner')
  })

  it('resolves the DeepSeek catalog ids out of the fallback (two-level assertion lock)', () => {
    const fallback = resolveConfig({}).defaultPrice
    // Level 1: the core acceptance assertion — the priceFor result must not
    // be the unpriced fallback for a catalog model.
    expect(priceFor(mergePrices({}), fallback, 'deepseek-official', 'deepseek-flash')).not.toBe(fallback)
    expect(priceFor(mergePrices({}), fallback, 'deepseek-official', 'deepseek-v4-pro')).not.toBe(fallback)
    // Level 2: catalog-alignment fixture — both alpha.2 catalog ids are
    // pinned in the built-in table (red here means the table drifted).
    expect(BUILTIN_PRICES['deepseek-flash']).toMatchObject({ input: 0.28, output: 1.12, cacheRead: 0.0056, cacheWrite: 0.28 })
    expect(BUILTIN_PRICES['deepseek-v4-pro']).toMatchObject({ input: 1.25, output: 3.75, cacheRead: 0.042, cacheWrite: 1.25 })
  })

  it('keys today by the injected clock', () => {
    expect(dayKey(FIXED_NOW)).toBe('2026-08-16')
    expect(monthKey(FIXED_NOW)).toBe('2026-08')
  })

  it('keys days by the configured time zone instead of UTC', () => {
    const lateUtc = Date.parse('2026-12-09T23:30:00Z') // 07:30 on 12-10 in UTC+8
    expect(dayKey(lateUtc, 'UTC')).toBe('2026-12-09')
    expect(monthKey(lateUtc, 'UTC')).toBe('2026-12')
    expect(dayKey(lateUtc, 'Asia/Shanghai')).toBe('2026-12-10')
    expect(monthKey(Date.parse('2026-12-31T23:30:00Z'), 'Asia/Shanghai')).toBe('2027-01')
  })

  it('rolls the daily bucket over at local midnight, not UTC midnight', () => {
    let now = Date.parse('2026-12-09T15:30:00Z') // 23:30 12-09 in Asia/Shanghai
    const aggregator = new BudgetAggregator(resolveConfig({ timezone: 'Asia/Shanghai' }), () => now)
    aggregator.setAttribution('deepseek', 'deepseek-chat')
    aggregator.recordUsage('s1', { inputTokens: 1_000_000, outputTokens: 0 })
    expect(aggregator.todayUsage().inputTokens).toBe(1_000_000)
    now = Date.parse('2026-12-09T16:30:00Z') // 00:30 12-10 in Asia/Shanghai
    expect(aggregator.todayUsage().inputTokens).toBe(0)
    const history = aggregator.dayHistory(2)
    expect(history.map(day => day.day)).toEqual(['2026-12-09', '2026-12-10'])
    expect(history[0]?.usage.inputTokens).toBe(1_000_000)
    expect(history[1]?.usage.inputTokens).toBe(0)
  })

  it('tracks reasoning tokens with an explicit seen flag (omitted is not zero)', () => {
    const aggregator = makeAggregator()
    aggregator.setAttribution('deepseek', 'deepseek-flash')
    aggregator.recordUsage('s1', { inputTokens: 1_000, outputTokens: 100 })
    const unseen = aggregator.modelUsage().find(entry => entry.model === 'deepseek-flash')
    expect(unseen?.reasoningTokens).toBe(0)
    expect(unseen?.reasoningTokensSeen).toBe(false)
    // A missing reading is persisted as absent, never as a fabricated zero.
    expect(aggregator.exportState().days['2026-08-16']?.models['deepseek-flash']?.reasoningTokens).toBeUndefined()

    aggregator.recordUsage('s1', { inputTokens: 1_000, outputTokens: 100, reasoningTokens: 40 })
    const seen = aggregator.modelUsage().find(entry => entry.model === 'deepseek-flash')
    expect(seen?.reasoningTokens).toBe(40)
    expect(seen?.reasoningTokensSeen).toBe(true)
  })

  it('round-trips reasoning tokens through export/restore', () => {
    const source = makeAggregator()
    source.setAttribution('deepseek', 'deepseek-flash')
    source.recordUsage('s1', { inputTokens: 1_000, outputTokens: 100, reasoningTokens: 40 })
    const restored = makeAggregator()
    restored.restoreState(source.exportState())
    const entry = restored.modelUsage().find(model => model.model === 'deepseek-flash')
    expect(entry?.reasoningTokens).toBe(40)
    expect(entry?.reasoningTokensSeen).toBe(true)
  })

  it('caps the latency window per model', () => {    const aggregator = makeAggregator()
    for (let index = 0; index < 250; index++) aggregator.recordLatency('m1', index)
    const models = aggregator.modelUsage()
    expect(models.length).toBe(0) // no usage recorded yet
    aggregator.setAttribution('acme', 'm1')
    aggregator.recordUsage('s1', { inputTokens: 1, outputTokens: 0 })
    const usage = aggregator.modelUsage().find(entry => entry.model === 'm1')
    expect(usage?.latencyMs.length).toBe(200)
  })

  it('tracks and lifts blocked scopes', () => {
    const aggregator = makeAggregator()
    expect(aggregator.blockedScopes).toEqual([])
    aggregator.blockScope('daily')
    expect(aggregator.blockedScopes).toEqual(['daily'])
    aggregator.unblockScope('daily')
    expect(aggregator.blockedScopes).toEqual([])
  })

  it('applies a session block to that session only', () => {
    const aggregator = makeAggregator()
    expect(aggregator.blockScope('session', 'A')).toBe(true)
    expect(aggregator.blockScope('session', 'A')).toBe(false)
    expect(aggregator.blockedScopesFor('A')).toEqual(['session'])
    expect(aggregator.blockedScopesFor('B')).toEqual([])
    expect(aggregator.isBlocked('A')).toBe(true)
    expect(aggregator.isBlocked('B')).toBe(false)
    expect(aggregator.snapshotFor('A').blockedScopes).toEqual(['session'])
    expect(aggregator.snapshotFor('B').blockedScopes).toEqual([])
    aggregator.unblockScope('session', 'A')
    expect(aggregator.isBlocked('A')).toBe(false)
  })

  it('lifts a daily block when the local calendar day rolls over', () => {
    let now = Date.parse('2026-12-09T10:00:00Z')
    const aggregator = new BudgetAggregator(resolveConfig({ timezone: 'UTC' }), () => now)
    expect(aggregator.blockScope('daily')).toBe(true)
    expect(aggregator.blockedScopes).toEqual(['daily'])
    now = Date.parse('2026-12-10T00:00:01Z')
    expect(aggregator.blockedScopes).toEqual([])
    expect(aggregator.isBlocked('s1')).toBe(false)
  })

  it('lifts a monthly block when the local calendar month rolls over', () => {
    let now = Date.parse('2026-12-31T23:59:00Z')
    const aggregator = new BudgetAggregator(resolveConfig({ timezone: 'UTC' }), () => now)
    expect(aggregator.blockScope('monthly')).toBe(true)
    now = Date.parse('2027-01-01T00:00:01Z')
    expect(aggregator.blockedScopes).toEqual([])
  })

  it('records alerts newest-first and bounded', () => {
    const aggregator = makeAggregator()
    for (let index = 0; index < 60; index++) {
      aggregator.recordAlert({ scope: 'daily', kind: 'warn', at: FIXED_NOW - index, usedUsd: 1, capUsd: 2 })
    }
    const snapshot = aggregator.snapshotFor('s1')
    expect(snapshot.alerts.length).toBe(50)
    expect(snapshot.alerts[0]?.at).toBe(FIXED_NOW - 59)
    expect(snapshot.alerts[49]?.at).toBe(FIXED_NOW - 10)
  })

  it('returns a zero-filled per-day history, oldest first', () => {
    const aggregator = makeAggregator()
    aggregator.setAttribution('deepseek', 'deepseek-chat')
    aggregator.recordUsage('s1', { inputTokens: 1_000_000, outputTokens: 0 })
    const days = aggregator.dayHistory(3)
    expect(days.map(day => day.day)).toEqual(['2026-08-14', '2026-08-15', '2026-08-16'])
    expect(days[2]?.usage.costUsd).toBeCloseTo(0.27)
    expect(days[0]?.usage.costUsd).toBe(0)
    expect(days[1]?.usage.costUsd).toBe(0)
  })

  it('exposes historyDays entries in the snapshot', () => {
    const aggregator = new BudgetAggregator(resolveConfig({ historyDays: 5 }), () => FIXED_NOW)
    expect(aggregator.snapshotFor('s1').days.length).toBe(5)
  })

  it('round-trips day/month buckets through export/restore (cross-restart accumulation)', () => {
    const source = makeAggregator()
    source.setAttribution('deepseek', 'deepseek-chat')
    source.recordUsage('s1', { inputTokens: 1_000_000, outputTokens: 100_000 })
    const persisted = source.exportState()

    const restored = makeAggregator()
    restored.restoreState(persisted)
    // The restored aggregator reflects the persisted day/month usage.
    expect(restored.todayUsage().inputTokens).toBe(1_000_000)
    expect(restored.monthUsage().outputTokens).toBe(100_000)

    // Accumulating a new record on top keeps the restored totals.
    restored.setAttribution('deepseek', 'deepseek-chat')
    restored.recordUsage('s2', { inputTokens: 500_000, outputTokens: 0 })
    expect(restored.todayUsage().inputTokens).toBe(1_500_000)
  })

  it('restore accumulates over an already-populated bucket instead of replacing it', () => {
    const target = makeAggregator()
    target.setAttribution('deepseek', 'deepseek-chat')
    target.recordUsage('s1', { inputTokens: 1_000_000, outputTokens: 0 })

    const extra = makeAggregator()
    extra.setAttribution('deepseek', 'deepseek-chat')
    extra.recordUsage('s2', { inputTokens: 500_000, outputTokens: 0 })

    target.restoreState(extra.exportState())
    expect(target.todayUsage().inputTokens).toBe(1_500_000)
  })
})
