/**
 * The usage aggregator: turns the session event stream into per-session,
 * per-day, and per-month token/cost/carbon buckets plus per-model latency
 * windows. Pure state and pure accounting — the caller feeds events and the
 * aggregator owns no I/O, no timers, and no Cordis services, so every policy
 * path is unit-testable without a harness.
 *
 * @module dsh-budget/aggregate
 */

import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { estimateUsageCost, mergePrices, priceFor, type PriceEntry } from '../estimate/prices.ts'
import { tokenCarbon } from '../estimate/carbon.ts'
import type { ResolvedConfig } from '../config.ts'

/** One scope's token buckets (disjoint, mirroring TokenUsage). */
export interface TokenBuckets {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}

/** One scope's aggregated usage. */
export interface ScopeUsage extends TokenBuckets {
  costUsd: number
  carbonKg: number
}

/** Empty usage record. */
export function emptyUsage(): ScopeUsage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, carbonKg: 0 }
}

/** One model's aggregated usage plus latency statistics. */
export interface ModelUsage extends ScopeUsage {
  provider: string
  model: string
  /** Output tokens the provider reported as reasoning (thinking) tokens. */
  reasoningTokens: number
  /** Whether any record carried `reasoningTokens`; false = host omitted it (show n/a, never 0%). */
  reasoningTokensSeen: boolean
  /** Latency samples kept for this model (ms). */
  latencyMs: readonly number[]
  /** `false` when the model is unpriced (cost contribution is 0, cost unknown). */
  priced: boolean
}

/** One persisted model usage entry (latency windows stay process-local, so they are excluded). */
export interface PersistedModelUsage {
  provider: string
  model: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  costUsd: number
  carbonKg: number
  /** `false` when the model was unpriced at record time (absent = priced). */
  priced?: boolean | undefined
  /** Present only when the host reported reasoning tokens (absent = unknown, not zero). */
  reasoningTokens?: number | undefined
}

/** One persisted day/month bucket. */
export interface PersistedBucket {
  total: ScopeUsage
  models: Record<string, PersistedModelUsage>
}

/** The durable cross-restart subset of aggregator state (day + month buckets). */
export interface PersistedBudgetState {
  days: Record<string, PersistedBucket>
  months: Record<string, PersistedBucket>
}

/** One recorded threshold alert. */
export interface AlertRecord {
  scope: 'session' | 'daily' | 'monthly'
  kind: 'warn' | 'over'
  at: number
  usedUsd: number
  capUsd: number
}

/** One day's aggregated usage in the per-day history. */
export interface DayUsage {
  /** Local calendar day key (configured time zone), `YYYY-MM-DD`. */
  day: string
  usage: ScopeUsage
}

/** One local calendar date, in the configured time zone. */
interface CalendarParts {
  year: number
  month: number
  day: number
}

/** Cache one formatter per IANA time zone (local time uses Date getters). */
const ZONE_FORMATTERS = new Map<string, Intl.DateTimeFormat>()

/** Read the calendar date of one instant in a time zone (`local` = host zone). */
function calendarParts(timestamp: number, timeZone: string): CalendarParts {
  const date = new Date(timestamp)
  if (timeZone === 'local' || timeZone === '') {
    return { year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate() }
  }
  let formatter = ZONE_FORMATTERS.get(timeZone)
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    })
    ZONE_FORMATTERS.set(timeZone, formatter)
  }
  const parts = formatter.formatToParts(date)
  const value = (type: 'year' | 'month' | 'day'): number => Number(parts.find(part => part.type === type)?.value)
  return { year: value('year'), month: value('month'), day: value('day') }
}

/** Shift a calendar date by whole days (UTC arithmetic, so DST never skips or repeats a day). */
function shiftCalendarDay(parts: CalendarParts, days: number): CalendarParts {
  const shifted = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days))
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate() }
}

/** Format one calendar date as `YYYY-MM-DD`. */
function formatDay(parts: CalendarParts): string {
  return `${String(parts.year).padStart(4, '0')}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`
}

/** Format one calendar date as `YYYY-MM`. */
function formatMonth(parts: CalendarParts): string {
  return `${String(parts.year).padStart(4, '0')}-${String(parts.month).padStart(2, '0')}`
}

/**
 * Calendar day key in the configured time zone (default: host local time).
 *
 * @param timestamp - epoch milliseconds.
 * @param timeZone - `local` or an IANA time zone name.
 * @returns `YYYY-MM-DD` for the local calendar date.
 */
export function dayKey(timestamp: number, timeZone = 'local'): string {
  return formatDay(calendarParts(timestamp, timeZone))
}

/**
 * Calendar month key in the configured time zone (default: host local time).
 *
 * @param timestamp - epoch milliseconds.
 * @param timeZone - `local` or an IANA time zone name.
 * @returns `YYYY-MM` for the local calendar month.
 */
export function monthKey(timestamp: number, timeZone = 'local'): string {
  return formatMonth(calendarParts(timestamp, timeZone))
}

/** Internal aggregation state. */
interface AggregatorState {
  sessions: Map<string, ScopeUsage>
  days: Map<string, { total: ScopeUsage; models: Map<string, ModelUsage> }>
  months: Map<string, { total: ScopeUsage; models: Map<string, ModelUsage> }>
  latency: Map<string, number[]>
  /** Global daily/monthly blocks (session blocks are keyed by session id). */
  blockedScopes: Set<'daily' | 'monthly'>
  /** Session ids whose session cap is blocked; '' = an unattributed fallback block. */
  sessionBlocks: Set<string>
  /** Calendar day the daily block was set on (a new day auto-lifts it). */
  blockedDay: string | undefined
  /** Calendar month the monthly block was set in (a new month auto-lifts it). */
  blockedMonth: string | undefined
  alerts: AlertRecord[]
  lastAlertAt: Map<string, number>
  /** Latest provider/model attribution (fallback for sessions without a header). */
  provider: string
  model: string
  /** Per-session provider/model attribution (request/header keyed by session id). */
  attributionBySession: Map<string, { provider: string; model: string }>
}

/** Everything the panel and the /budget command read (session-attributed via {@link BudgetAggregator.snapshotFor}). */
export interface BudgetSnapshot {
  session: ScopeUsage
  today: ScopeUsage
  thisMonth: ScopeUsage
  models: readonly ModelUsage[]
  /** Alerts in reverse chronological order. */
  alerts: readonly AlertRecord[]
  blockedScopes: readonly ('session' | 'daily' | 'monthly')[]
  /** Per-day usage over the last `historyDays` days, oldest first. */
  days: readonly DayUsage[]
}

/**
 * The runtime aggregator. All methods are synchronous; the caller invokes
 * them from the session-event listener (the event hot path).
 */
export class BudgetAggregator {
  private readonly state: AggregatorState
  private readonly table: Record<string, PriceEntry>
  /** Provider/model pairs already reported as unpriced (warn-once dedupe). */
  private readonly unpricedWarned = new Map<string, true>()

  /**
   * @param config - resolved plugin config.
   * @param now - clock (defaults to Date.now).
   * @param onUnpriced - optional hook fired once per provider/model the first
   *   time an unpriced model contributes usage (warn-once dedupe lives here
   *   so tests can assert single calls without a logger).
   */
  constructor(
    private readonly config: ResolvedConfig,
    private readonly now: () => number = Date.now,
    onUnpriced?: (provider: string, model: string) => void,
  ) {
    this.table = mergePrices(config.prices)
    this.onUnpriced = onUnpriced
    this.state = {
      sessions: new Map(),
      days: new Map(),
      months: new Map(),
      latency: new Map(),
      blockedScopes: new Set(),
      sessionBlocks: new Set(),
      blockedDay: undefined,
      blockedMonth: undefined,
      alerts: [],
      lastAlertAt: new Map(),
      provider: '',
      model: '',
      attributionBySession: new Map(),
    }
  }

  private readonly onUnpriced: ((provider: string, model: string) => void) | undefined

  /**
   * Update the provider/model attribution from a request header.
   *
   * @param provider - provider route from the header.
   * @param model - model id from the header.
   * @param sessionId - owning session, when known: stored per session so a
   *   concurrent session's header cannot re-attribute this session's usage.
   */
  setAttribution(provider: string, model: string, sessionId?: string): void {
    this.state.provider = provider
    this.state.model = model
    if (sessionId !== undefined) this.state.attributionBySession.set(sessionId, { provider, model })
  }

  /**
   * The provider/model attribution for one session (or the latest header).
   *
   * @param sessionId - owning session; omitted = the latest observed header.
   * @returns the attributed provider/model.
   */
  attribution(sessionId?: string): { provider: string; model: string } {
    if (sessionId !== undefined && sessionId !== '') {
      const perSession = this.state.attributionBySession.get(sessionId)
      if (perSession !== undefined) return perSession
    }
    return { provider: this.state.provider, model: this.state.model }
  }

  /** Resolve the attribution for one usage record: explicit > session header > latest header. */
  private attributionFor(sessionId: string, explicit: { provider: string; model: string } | undefined): { provider: string; model: string } {
    if (explicit !== undefined && (explicit.provider !== '' || explicit.model !== '')) return explicit
    return this.attribution(sessionId)
  }

  /**
   * Record one usage payload against its own attribution. Unknown or zero
   * usage is a no-op.
   *
   * @param sessionId - owning session id (string form).
   * @param usage - the token usage payload.
   * @param attribution - the provider/model that produced this usage (for
   *   example `assistant/message.message.source`); omitted falls back to the
   *   session's latest request header, then to the latest header overall.
   */
  recordUsage(sessionId: string, usage: TokenUsage, attribution?: { provider: string; model: string }): void {
    const input = usage.inputTokens
    const output = usage.outputTokens
    const cacheRead = usage.cacheReadTokens ?? 0
    const cacheWrite = usage.cacheWriteTokens ?? 0
    const reasoning = usage.reasoningTokens
    if (input + output + cacheRead + cacheWrite <= 0) return

    const attributed = this.attributionFor(sessionId, attribution)
    const resolvedPrice = priceFor(this.table, this.config.defaultPrice, attributed.provider, attributed.model)
    // The fallback object carries `priced:false` unless the user explicitly
    // priced unknown models: an unpriced model contributes ZERO cost (the
    // estimate would be a fabricated number) and surfaces as "cost unknown".
    const priced = resolvedPrice !== this.config.defaultPrice || this.config.defaultPrice.priced
    if (!priced) {
      const key = `${attributed.provider}/${attributed.model}`
      if (!this.unpricedWarned.has(key)) {
        this.unpricedWarned.set(key, true)
        this.onUnpriced?.(attributed.provider, attributed.model)
      }
    }
    const cost = priced ? estimateUsageCost(resolvedPrice, input, output, cacheRead, cacheWrite) : null
    const costUsd = cost?.totalCost ?? 0
    const tokens = input + output + cacheRead + cacheWrite
    const carbon = this.config.carbon.enabled
      ? tokenCarbon(tokens, this.config.carbon.energyKwhPerToken, this.config.carbon.pue, this.config.carbon.region).co2Kg
      : 0

    const add = (target: ScopeUsage): void => {
      target.inputTokens += input
      target.outputTokens += output
      target.cacheReadTokens += cacheRead
      target.cacheWriteTokens += cacheWrite
      target.costUsd += costUsd
      target.carbonKg += carbon
    }

    const session = this.state.sessions.get(sessionId) ?? emptyUsage()
    add(session)
    this.state.sessions.set(sessionId, session)

    const at = this.now()
    const timeZone = this.config.timezone
    const dayKeyAt = dayKey(at, timeZone)
    const day = this.state.days.get(dayKeyAt) ?? { total: emptyUsage(), models: new Map() }
    add(day.total)
    this.addModel(day.models, attributed, input, output, cacheRead, cacheWrite, costUsd, carbon, priced, reasoning)
    this.state.days.set(dayKeyAt, day)

    const monthKeyAt = monthKey(at, timeZone)
    const month = this.state.months.get(monthKeyAt) ?? { total: emptyUsage(), models: new Map() }
    add(month.total)
    this.addModel(month.models, attributed, input, output, cacheRead, cacheWrite, costUsd, carbon, priced, reasoning)
    this.state.months.set(monthKeyAt, month)
  }

  /** Record one measured call duration for one model. */
  recordLatency(model: string, durationMs: number): void {
    if (!this.config.latency.enabled || !Number.isFinite(durationMs) || durationMs < 0) return
    const window = this.state.latency.get(model) ?? []
    window.push(durationMs)
    if (window.length > this.config.latency.windowSize) window.shift()
    this.state.latency.set(model, window)
  }

  /**
   * Conservative USD estimate for one in-flight request, used to reserve
   * budget before parallel streams can race the post-hoc usage accounting.
   * Uses the same resolved price table as {@link recordUsage}; unpriced routes
   * contribute 0 (their actual cost is already treated as unknown/0). The
   * input side uses the more expensive of the input/cache rates so a request
   * that hits the cache-write path cannot exceed the reservation.
   */
  estimateRequestCostUsd(provider: string, model: string, inputTokens: number, outputTokens: number): number {
    const price = priceFor(this.table, this.config.defaultPrice, provider, model)
    const priced = price !== this.config.defaultPrice || this.config.defaultPrice.priced
    if (!priced) return 0
    const inputPrice = Math.max(price.input, price.cacheRead ?? 0, price.cacheWrite ?? price.input)
    return (Math.max(0, inputTokens) * inputPrice + Math.max(0, outputTokens) * price.output) / 1_000_000
  }

  /** Merge one usage record into a per-model map. */
  private addModel(
    models: Map<string, ModelUsage>,
    attribution: { provider: string; model: string },
    input: number,
    output: number,
    cacheRead: number,
    cacheWrite: number,
    costUsd: number,
    carbonKg: number,
    priced: boolean,
    reasoningTokens: number | undefined,
  ): void {
    const model = attribution.model || 'unknown'
    const entry = models.get(model) ?? {
      provider: attribution.provider || 'unknown',
      model,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      carbonKg: 0,
      reasoningTokens: 0,
      reasoningTokensSeen: false,
      latencyMs: [],
      priced: true,
    }
    entry.inputTokens += input
    entry.outputTokens += output
    entry.cacheReadTokens += cacheRead
    entry.cacheWriteTokens += cacheWrite
    entry.costUsd += costUsd
    entry.carbonKg += carbonKg
    if (reasoningTokens !== undefined) {
      entry.reasoningTokens += reasoningTokens
      entry.reasoningTokensSeen = true
    }
    // One unpriced record marks the whole line unpriced (its cost is 0 either way).
    entry.priced = entry.priced && priced
    models.set(model, entry)
  }

  /** Read one session's usage (empty when unknown). */
  sessionUsage(sessionId: string): ScopeUsage {
    return this.state.sessions.get(sessionId) ?? emptyUsage()
  }

  /** Read today's usage. */
  todayUsage(): ScopeUsage {
    return this.state.days.get(dayKey(this.now(), this.config.timezone))?.total ?? emptyUsage()
  }

  /** Read this month's usage. */
  monthUsage(): ScopeUsage {
    return this.state.months.get(monthKey(this.now(), this.config.timezone))?.total ?? emptyUsage()
  }

  /**
   * Per-day usage over the last `limit` local calendar days, oldest first,
   * zero-filled for days with no recorded usage. Keys are derived from the
   * injected clock and the configured time zone, so a fixed test clock yields
   * a stable series.
   *
   * @param limit - number of trailing days to return.
   */
  dayHistory(limit: number): DayUsage[] {
    const now = this.now()
    const timeZone = this.config.timezone
    const today = calendarParts(now, timeZone)
    const result: DayUsage[] = []
    for (let offset = limit - 1; offset >= 0; offset -= 1) {
      const key = formatDay(shiftCalendarDay(today, -offset))
      result.push({ day: key, usage: this.state.days.get(key)?.total ?? emptyUsage() })
    }
    return result
  }

  /** Per-model usage (today) with latency percentiles, sorted by cost. */
  modelUsage(): ModelUsage[] {
    const day = this.state.days.get(dayKey(this.now(), this.config.timezone))
    const list = [...(day?.models.values() ?? [])]
    for (const entry of list) {
      const window = this.state.latency.get(entry.model) ?? []
      entry.latencyMs = [...window]
    }
    list.sort((a, b) => b.costUsd - a.costUsd)
    return list
  }

  /** Record one threshold alert (bounded to the most recent 50). */
  recordAlert(alert: AlertRecord): void {
    this.state.alerts.unshift(alert)
    if (this.state.alerts.length > 50) this.state.alerts.length = 50
    this.state.lastAlertAt.set(`${alert.scope}:${alert.kind}`, alert.at)
  }

  /** Milliseconds since the last alert of the same scope+kind (Infinity when none). */
  lastAlertAge(scope: 'session' | 'daily' | 'monthly', kind: 'warn' | 'over', at: number): number {
    const last = this.state.lastAlertAt.get(`${scope}:${kind}`)
    return last === undefined ? Number.POSITIVE_INFINITY : at - last
  }

  /** Drop daily/monthly blocks whose calendar period has rolled over. */
  private refreshBlocks(): void {
    if (this.state.blockedScopes.size === 0) return
    const now = this.now()
    const timeZone = this.config.timezone
    if (this.state.blockedScopes.has('daily') && this.state.blockedDay !== dayKey(now, timeZone)) {
      this.state.blockedScopes.delete('daily')
      this.state.blockedDay = undefined
    }
    if (this.state.blockedScopes.has('monthly') && this.state.blockedMonth !== monthKey(now, timeZone)) {
      this.state.blockedScopes.delete('monthly')
      this.state.blockedMonth = undefined
    }
  }

  /** Whether one session is blocked by its session-scoped cap. */
  private sessionBlocked(sessionId: string): boolean {
    return this.state.sessionBlocks.has(sessionId) || this.state.sessionBlocks.has('')
  }

  /**
   * The union of currently active blocked scopes (any session's session block
   * included). Per-request decisions should use {@link blockedScopesFor}.
   */
  get blockedScopes(): readonly ('session' | 'daily' | 'monthly')[] {
    this.refreshBlocks()
    const scopes: Array<'session' | 'daily' | 'monthly'> = []
    if (this.state.sessionBlocks.size > 0) scopes.push('session')
    if (this.state.blockedScopes.has('daily')) scopes.push('daily')
    if (this.state.blockedScopes.has('monthly')) scopes.push('monthly')
    return scopes
  }

  /**
   * The blocked scopes that apply to one session: its own session block plus
   * the global daily/monthly blocks. Another session's session block does not
   * leak here.
   */
  blockedScopesFor(sessionId: string): readonly ('session' | 'daily' | 'monthly')[] {
    this.refreshBlocks()
    const scopes: Array<'session' | 'daily' | 'monthly'> = []
    if (this.sessionBlocked(sessionId)) scopes.push('session')
    if (this.state.blockedScopes.has('daily')) scopes.push('daily')
    if (this.state.blockedScopes.has('monthly')) scopes.push('monthly')
    return scopes
  }

  /** Whether any block applies to one session. */
  isBlocked(sessionId: string): boolean {
    return this.blockedScopesFor(sessionId).length > 0
  }

  /**
   * Mark one scope blocked (over-limit with block/degrade policy).
   *
   * @param scope - blocked scope.
   * @param sessionId - owning session for the `session` scope.
   * @returns true when this call transitioned the scope into blocked (false
   *   when it was already blocked).
   */
  blockScope(scope: 'session' | 'daily' | 'monthly', sessionId?: string): boolean {
    this.refreshBlocks()
    if (scope === 'session') {
      const key = sessionId ?? ''
      if (this.state.sessionBlocks.has(key)) return false
      this.state.sessionBlocks.add(key)
      return true
    }
    if (this.state.blockedScopes.has(scope)) return false
    this.state.blockedScopes.add(scope)
    const now = this.now()
    if (scope === 'daily') this.state.blockedDay = dayKey(now, this.config.timezone)
    else this.state.blockedMonth = monthKey(now, this.config.timezone)
    return true
  }

  /**
   * Lift a block (user confirmation through /budget unblock or the panel).
   *
   * @param scope - scope to lift.
   * @param sessionId - session to lift for the `session` scope; omitted lifts
   *   every session block.
   */
  unblockScope(scope: 'session' | 'daily' | 'monthly', sessionId?: string): void {
    if (scope === 'session') {
      if (sessionId === undefined) {
        this.state.sessionBlocks.clear()
      } else {
        this.state.sessionBlocks.delete(sessionId)
        // The '' entry is the unattributed fallback block; lifting a session
        // block must not leave that fallback blocking the same request.
        this.state.sessionBlocks.delete('')
      }
      return
    }
    this.state.blockedScopes.delete(scope)
    if (scope === 'daily') this.state.blockedDay = undefined
    else this.state.blockedMonth = undefined
  }

  /**
   * The per-scope snapshot for one session (the panel and the command
   * attribute usage to the session that owns the view).
   *
   * @param sessionId - owning session id.
   * @returns the session-attributed snapshot.
   */
  snapshotFor(sessionId: string): BudgetSnapshot {
    return {
      session: this.sessionUsage(sessionId),
      today: this.todayUsage(),
      thisMonth: this.monthUsage(),
      models: this.modelUsage(),
      alerts: [...this.state.alerts],
      blockedScopes: this.blockedScopesFor(sessionId),
      days: this.dayHistory(this.config.historyDays),
    }
  }

  /** Serialize the day/month buckets (the durable cross-restart subset). */
  exportState(): PersistedBudgetState {
    return {
      days: this.serializeBuckets(this.state.days),
      months: this.serializeBuckets(this.state.months),
    }
  }

  /** Merge a persisted state back into the live day/month buckets (restore on mount). */
  restoreState(state: PersistedBudgetState): void {
    this.restoreBuckets(this.state.days, state.days)
    this.restoreBuckets(this.state.months, state.months)
  }

  /** Serialize one day/month bucket map into plain JSON. */
  private serializeBuckets(
    buckets: Map<string, { total: ScopeUsage; models: Map<string, ModelUsage> }>,
  ): Record<string, PersistedBucket> {
    const out: Record<string, PersistedBucket> = {}
    for (const [key, bucket] of buckets) {
      const models: Record<string, PersistedModelUsage> = {}
      for (const [model, usage] of bucket.models) {
        models[model] = {
          provider: usage.provider,
          model: usage.model,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cacheReadTokens: usage.cacheReadTokens,
          cacheWriteTokens: usage.cacheWriteTokens,
          costUsd: usage.costUsd,
          carbonKg: usage.carbonKg,
          priced: usage.priced,
          ...usage.reasoningTokensSeen ? { reasoningTokens: usage.reasoningTokens } : {},
        }
      }
      out[key] = { total: { ...bucket.total }, models }
    }
    return out
  }

  /** Merge one persisted bucket map into a live bucket map (accumulating, not replacing). */
  private restoreBuckets(
    target: Map<string, { total: ScopeUsage; models: Map<string, ModelUsage> }>,
    persisted: Record<string, PersistedBucket>,
  ): void {
    for (const [key, bucket] of Object.entries(persisted)) {
      const existing = target.get(key) ?? { total: emptyUsage(), models: new Map() }
      this.addToScope(existing.total, bucket.total)
      for (const [model, usage] of Object.entries(bucket.models)) {
        const entry = existing.models.get(model) ?? {
          provider: usage.provider,
          model,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: 0,
          carbonKg: 0,
          reasoningTokens: 0,
          reasoningTokensSeen: false,
          latencyMs: [],
          priced: true,
        }
        entry.provider = usage.provider
        entry.inputTokens += usage.inputTokens
        entry.outputTokens += usage.outputTokens
        entry.cacheReadTokens += usage.cacheReadTokens
        entry.cacheWriteTokens += usage.cacheWriteTokens
        entry.costUsd += usage.costUsd
        entry.carbonKg += usage.carbonKg
        if (usage.reasoningTokens !== undefined) {
          entry.reasoningTokens += usage.reasoningTokens
          entry.reasoningTokensSeen = true
        }
        entry.priced = entry.priced && (usage.priced ?? true)
        existing.models.set(model, entry)
      }
      target.set(key, existing)
    }
  }

  /** Add one scope usage into another (accumulate every field). */
  private addToScope(target: ScopeUsage, source: ScopeUsage): void {
    target.inputTokens += source.inputTokens
    target.outputTokens += source.outputTokens
    target.cacheReadTokens += source.cacheReadTokens
    target.cacheWriteTokens += source.cacheWriteTokens
    target.costUsd += source.costUsd
    target.carbonKg += source.carbonKg
  }
}
