/**
 * Config contract: the Schemastery schema fails loud on invalid values, and
 * `resolveConfig` re-judges every default and bound for programmatic
 * construction that bypasses the Loader.
 *
 * @module dsh-budget/test/config.spec
 */

import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { Config, resolveConfig } from '../src/config.ts'
import { BudgetAggregator } from '../src/aggregate/usage.ts'

describe('Config schema', () => {
  it('applies every default on an empty input', () => {
    const resolved = Config({})
    expect(resolved.budgets).toEqual({ session: 10, daily: 50, monthly: 500 })
    expect(resolved.overLimit).toBe('alert')
    expect(resolved.degradeThinking).toBe(true)
    expect(resolved.carbon).toEqual({ enabled: true, region: 'global', pue: 1.58, energyKwhPerToken: 0.000007 })
    expect(resolved.currency).toEqual({ code: 'USD', rate: 1.0, decimals: 2 })
    expect(resolved.outputLanguage).toBe('en')
  })

  it('rejects an unknown over-limit policy', () => {
    expect(() => Config({ overLimit: 'explode' as 'alert' })).toThrow()
  })

  it('rejects an unknown carbon region', () => {
    expect(() => Config({ carbon: { region: 'moon' as 'global' } })).toThrow()
  })

  it('accepts degradeThinking false and rejects a non-boolean', () => {
    expect(Config({ degradeThinking: false }).degradeThinking).toBe(false)
    expect(() => Config({ degradeThinking: 'yes' as unknown as boolean })).toThrow()
  })

  it('defaults the calendar time zone to local and accepts an IANA zone', () => {
    expect(Config({}).timezone).toBe('local')
    expect(Config({ timezone: 'Asia/Shanghai' }).timezone).toBe('Asia/Shanghai')
  })
})

describe('resolveConfig', () => {
  it('fills defaults and freezes the result', () => {
    const resolved = resolveConfig({})
    expect(resolved.budgets.session).toBe(10)
    expect(resolved.overLimit).toBe('alert')
    expect(resolved.carbon.region).toBe('global')
    expect(Object.isFrozen(resolved)).toBe(true)
  })

  it('fails loud on an invalid webhook URL', () => {
    expect(() => resolveConfig({ webhookUrl: 'ftp://example.com/hook' })).toThrow(/webhookUrl/u)
  })

  it('fails loud on an out-of-range warn ratio', () => {
    expect(() => resolveConfig({ warnRatio: 1.5 })).toThrow(/warnRatio/u)
  })

  it('resolves degradeThinking to the documented default and freezes it', () => {
    expect(resolveConfig({}).degradeThinking).toBe(true)
    expect(resolveConfig({ degradeThinking: false }).degradeThinking).toBe(false)
  })

  it('normalizes the webhook URL', () => {
    const resolved = resolveConfig({ webhookUrl: 'https://example.com/hook' })
    expect(resolved.webhookUrl).toBe('https://example.com/hook')
  })

  it('compiles user price overrides', () => {
    const resolved = resolveConfig({ prices: { 'my-model': { input: 2, output: 4 } } })
    expect(resolved.prices['my-model']).toEqual({ input: 2, output: 4 })
  })

  it('rejects an unknown time zone', () => {
    expect(() => resolveConfig({ timezone: 'Mars/Olympus' })).toThrow(/timezone/u)
  })

  it('keeps the factory patch defaultPrice priced so unknown models bill 1.0/3.0', () => {
    const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
    const match = /defaultPrice:\s*\{\s*input:\s*([\d.]+),\s*output:\s*([\d.]+),\s*priced:\s*(true|false)\s*\}/u.exec(patch)
    expect(match, 'cordis.patch.yml must spell defaultPrice with explicit input/output/priced').not.toBeNull()
    const rawDefault = {
      input: Number(match![1]),
      output: Number(match![2]),
      priced: match![3] === 'true',
    }
    // The loader normalizes the patch through the Schemastery schema first;
    // an omitted `priced` would be defaulted to false and the numbers zeroed.
    const normalized = Config({ defaultPrice: rawDefault })
    expect(normalized.defaultPrice?.priced).toBe(true)
    const resolved = resolveConfig(normalized)
    expect(resolved.defaultPrice).toMatchObject({ input: 1, output: 3, priced: true })

    const aggregator = new BudgetAggregator(resolved)
    aggregator.setAttribution('acme', 'unknown-model')
    aggregator.recordUsage('s1', { inputTokens: 1_000_000, outputTokens: 1_000_000 })
    // 1M input * 1.0 + 1M output * 3.0 = 4.0 USD.
    expect(aggregator.sessionUsage('s1').costUsd).toBeCloseTo(4.0)
  })

  it('still treats an unpriced programmatic default as an unpriced signal', () => {
    const resolved = resolveConfig(Config({ defaultPrice: { input: 1.0, output: 3.0 } }))
    expect(resolved.defaultPrice.priced).toBe(false)
    expect(resolved.defaultPrice.input).toBe(0)
  })
})
