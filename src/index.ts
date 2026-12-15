/**
 * `dsh-budget` — cost governance for DeepSeek Harness. Aggregated
 * token/cost/carbon metering per model, session and day; session/daily/monthly
 * budget caps with threshold alerts (webhook + desktop notification flag) and
 * alert/block/degrade over-limit policies; per-model latency statistics; the
 * `budget` Typert Remote (`budget/status`, `budget/setSettings`,
 * `budget/unblock`) that the browser half's Settings tab consumes; the
 * `/budget` command; and `budget/alert` + `budget/block` session audit events
 * (suppressed on hosts whose fail-closed event vocabulary rejects them).
 *
 * Function plugin — no default export (the Loader unwraps
 * `exports.default ?? exports`).
 *
 * Seam notes (verified against 0.1.1-rc.2 and the local checkout):
 * - Usage arrives as `assistant/message` events (`usage?: TokenUsage`);
 *   provider/model attribution comes from the latest `request/header`
 *   (`header.config.provider` / `header.config.model`).
 * - Blocking happens on the `llm/stream` waterfall: when a scope is blocked
 *   the listener short-circuits (no `next()`) and yields a text block plus an
 *   error finish that names the budget breach — loop-built requests are
 *   deep-frozen and may NOT be rewritten, so `degrade` manifests the same way
 *   with corrective text naming the degraded model (plus the alert). A
 *   waterfall listener short-circuit is a deliberate claim, not a passthrough
 *   bug: pass-through paths always call `next()`.
 * - Soft landing: above the warn ratio (and before a block) DeepSeek requests
 *   are sent with `reasoningEffort: 'off'`; frozen loop requests are
 *   re-dispatched from a shallow copy, so the configured header stays intact.
 * - Session audit appends use the two-argument `Session.append` form (the
 *   pinned rc.2 peers have no append-envelope option).
 *
 * @module dsh-budget
 */

import type { Context } from '@deepseek-ai/cordis'
import type { FinishReason, GenerateOptions, ReasoningEffortId, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-tools'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { Config, resolveConfig } from './config.ts'
import { BudgetAggregator } from './aggregate/usage.ts'
import type { PersistedBudgetState } from './aggregate/usage.ts'
import { checkBudgets, sendWebhook, warnThresholdReached, type Degradation, type GovernanceHooks, type ScopeDecision } from './governance.ts'
import { ALERT_EVENT, auditAppendsAllowed, BLOCK_EVENT, DEGRADE_EVENT, type BudgetAlertEvent, type BudgetBlockEvent, type BudgetDegradeEvent } from './events.ts'
import { BudgetService, effectiveCap, type RuntimeSettings } from './service.ts'
import { budgetCommand } from './command.ts'
import { budgetDomainSpec } from './store.ts'

/**
 * The installed `@deepseek-ai/dsh-session` version: the session package
 * ships with the harness, so its version names the harness line. Read from
 * the package manifest next to the resolved entry.
 *
 * @returns the harness-line version, or undefined when the peer cannot be
 * resolved or the manifest cannot be read.
 */
function installedSessionVersion(): string | undefined {
  try {
    const entry = createRequire(import.meta.url).resolve('@deepseek-ai/dsh-session')
    let dir = dirname(entry)
    for (let depth = 0; depth < 6; depth++) {
      try {
        const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name?: unknown; version?: unknown }
        if (manifest.name === '@deepseek-ai/dsh-session' && typeof manifest.version === 'string') return manifest.version
      } catch (error) {
        // No manifest at this level (or unreadable): walk toward the root.
      }
      const parent = dirname(dir)
      if (parent === dir) return undefined
      dir = parent
    }
    return undefined
  } catch (error) {
    // The peer failed to resolve: treat the line as unknown (legacy write
    // behavior); the append guard below still surfaces write failures.
    return undefined
  }
}

// Service Definition — the plugin contract: `name`/`inject` plus the re-exported
// public surface below (Config schema, BudgetAggregator, BudgetService Remote,
// /budget command) declare the whole service/tool surface.
export const name = 'dsh-budget'

// Consumer — the plugin consumes the session store (declared in `inject`), the
// `llm/stream` waterfall, and the optional services (storageDomain, commands, llm).
/** Hard services: the session store every aggregation keys off. */
export const inject = ['sessions']

export { Config, resolveConfig } from './config.ts'
export type { ResolvedConfig } from './config.ts'
export { BudgetAggregator } from './aggregate/usage.ts'
export type { PersistedBudgetState, PersistedBucket, PersistedModelUsage } from './aggregate/usage.ts'
export { checkBudgets, degradationFor, warnThresholdReached } from './governance.ts'
export { BudgetService, effectiveCap } from './service.ts'
export { budgetCommand, parseBudgetArgs, renderBudgetModels, renderBudgetOverview } from './command.ts'
export { ALERT_EVENT, auditAppendsAllowed, BLOCK_EVENT, DEGRADE_EVENT } from './events.ts'
export { budgetDomainSpec, budgetStateSchema } from './store.ts'

/** The short-circuit stream the blocker yields when a scope is blocked. */
function blockedStream(message: string, code: string): AsyncIterable<StreamChunk> {
  const finish: FinishReason = { kind: 'error', failure: { message, code } }
  return (async function* (): AsyncGenerator<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: message }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: message } }
    yield { type: 'finish', reason: finish }
  })()
}

/** Output-token reservation fallback when a request carries no explicit maxTokens. */
const DEFAULT_RESERVED_OUTPUT_TOKENS = 65_536

/** Conservative multiplier on every in-flight estimate (pricing drift/tokenization safety). */
const RESERVATION_SAFETY_FACTOR = 1.25

/** Conservative input-token upper bound for one request (UTF-16 code units × 3 bytes + overhead). */
function estimateRequestInputTokens(options: GenerateOptions): number {
  let chars = 0
  try {
    if (typeof options.system === 'string') chars += options.system.length
    chars += JSON.stringify(options.messages ?? []).length
    if (options.tools !== undefined) chars += JSON.stringify(options.tools).length
    if (options.toolHistory !== undefined) chars += JSON.stringify(options.toolHistory).length
  } catch {
    chars += 65_536
  }
  return chars * 3 + 1_024
}

/** Output tokens an in-flight request may produce (the request cap or a conservative fallback). */
function reservedOutputTokens(options: GenerateOptions): number {
  const value = options.maxTokens
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.ceil(value)
    : DEFAULT_RESERVED_OUTPUT_TOKENS
}

/**
 * Whether a provider route belongs to the DeepSeek adapter line, whose
 * documented thinking switch is `reasoningEffort: 'off'`. Other routes keep
 * their own effort vocabulary and are never rewritten by this plugin.
 */
function isDeepSeekRoute(provider: string): boolean {
  return provider === 'deepseek' || provider.startsWith('deepseek-')
}

/** The structural surface of the optional `ctx.storageDomain` service (persistence). */
interface StorageDomainService {
  open(spec: unknown): Promise<{
    table(name: string): { get(key: string): PersistedBudgetState | undefined; put(key: string, value: PersistedBudgetState): Promise<unknown> }
    close(): Promise<void>
  }>
}

/**
 * Mount the plugin: resolve config, build the aggregator, restore any durable
 * day/month buckets, wire the session event feed, the budget checks, the
 * `llm/stream` blocker, the webhook alerts, the `budget` Remote service, and
 * the `/budget` command. Persistence is optional and degrades to in-memory
 * when the storage domain is absent.
 *
 * @param ctx - the plugin context (host).
 * @param config - raw plugin config.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const resolved = resolveConfig(config)
  const logger = ctx.logger('budget')
  const aggregator = new BudgetAggregator(resolved, Date.now, (provider, model) => {
    logger.warn(`unpriced model "${provider}/${model}": no price entry and no priced defaultPrice — its usage contributes 0 to budget accounting (cost unknown)`)
  })

  // Durable day/month persistence: restore once at mount and snapshot on a
  // timer. The storage domain is optional — when absent, aggregation stays
  // process-local (the pre-persistence behavior) and the plugin keeps working.
  // A02: the effect registers FIRST and the open promise lives in its closure
  // (one effect holds the registration and the resource), so an unload during
  // the async open can no longer interrupt the remaining registrations below;
  // the disposer flushes and closes the domain exactly once it resolves.
  if (resolved.persistence.enabled) {
    const storageDomain = ctx.get('storageDomain') as StorageDomainService | undefined
    if (storageDomain !== undefined) {
      ctx.effect(() => {
        let timer: ReturnType<typeof setInterval> | undefined
        const domainPromise = storageDomain.open(budgetDomainSpec)
        void domainPromise.then(domain => {
          const table = domain.table('state')
          const persisted = table.get('usage')
          if (persisted !== undefined) aggregator.restoreState(persisted)
          timer = setInterval(() => {
            void table.put('usage', aggregator.exportState()).catch(error => {
              logger.warn(`budget persistence write failed: ${error instanceof Error ? error.message : String(error)}`)
            })
          }, resolved.persistence.intervalMs)
        }).catch(error => {
          logger.warn(`budget persistence unavailable (degrading to in-memory): ${error instanceof Error ? error.message : String(error)}`)
        })
        return () => {
          if (timer !== undefined) clearInterval(timer)
          void domainPromise.then(async domain => {
            try {
              await domain.table('state').put('usage', aggregator.exportState())
            } catch (error) {
              logger.warn(`final budget persistence write failed: ${error instanceof Error ? error.message : String(error)}`)
            }
            try {
              await domain.close()
            } catch (error) {
              logger.warn(`budget persistence domain close failed: ${error instanceof Error ? error.message : String(error)}`)
            }
          }).catch(() => {
            // The open itself rejected (already warned); nothing to close.
          })
        }
      }, 'dsh-budget: persistence')
    }
  }

  const settings: RuntimeSettings = {
    sessionCapUsd: resolved.budgets.session ?? null,
    dailyCapUsd: resolved.budgets.daily ?? null,
    monthlyCapUsd: resolved.budgets.monthly ?? null,
    alertsEnabled: resolved.alertsEnabled,
    desktopNotifications: resolved.desktopNotifications,
  }
  let degradation: Degradation | undefined

  // Host event-vocabulary gate: from 0.1.2-alpha.1 the session read path
  // refuses logs containing event types outside the harness-known vocabulary
  // and no external registration surface exists, so appending
  // budget/alert + budget/block would poison the log. 0.1.2-alpha.3 keeps
  // the suppression: its envelope field is retained for stored-log read
  // compatibility only and Session.append still cannot stamp the marker.
  // The installed
  // @deepseek-ai/dsh-session package carries the harness line version, so
  // this probe distinguishes legacy lines (keep writing) from fail-closed
  // lines (suppress and log the degradation reason).
  const auditWritable = auditAppendsAllowed(installedSessionVersion())
  if (!auditWritable) {
    logger.warn('budget audit events suppressed on this harness (>= 0.1.2-alpha.1): the fail-closed session event vocabulary rejects logs containing unregistered event types and exposes no external registration surface; the alert/block/degrade trail degrades to the budget logger and webhook only')
  }

  const append = (session: Session, type: 'budget/alert' | 'budget/block' | 'budget/degrade', event: BudgetAlertEvent | BudgetBlockEvent | BudgetDegradeEvent): void => {
    if (!auditWritable) return
    // Session appends are reentrancy-guarded: the budget checks run inside the
    // `session/event` callback (during the publish of the triggering event),
    // so the audit append is deferred to a microtask that lands after publish.
    queueMicrotask(() => {
      try {
        session.append(type, event)
      } catch (error) {
        logger.warn(`audit append failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    })
  }

  const hooks: GovernanceHooks = {
    onAlert: (decision: ScopeDecision): void => {
      if (decision.capUsd === undefined || decision.state === 'ok') return
      logger.warn(`budget ${decision.scope} ${decision.state}: ${decision.usedUsd.toFixed(4)} USD of ${decision.capUsd} USD`)
      const session = currentSession()
      if (session !== undefined) {
        append(session, ALERT_EVENT, { scope: decision.scope, kind: decision.state, usedUsd: decision.usedUsd, capUsd: decision.capUsd })
      }
      if (resolved.webhookUrl !== undefined && settings.alertsEnabled) {
        void sendWebhook(resolved.webhookUrl, {
          plugin: 'dsh-budget',
          scope: decision.scope,
          kind: decision.state,
          usedUsd: decision.usedUsd,
          capUsd: decision.capUsd,
        }, resolved.webhookTimeoutMs, logger)
      }
    },
    onBlock: (scope: 'session' | 'daily' | 'monthly', pair: Degradation | undefined): void => {
      degradation = pair
      const session = currentSession()
      if (session !== undefined) {
        append(session, BLOCK_EVENT, { scope, blocked: true, ...(pair === undefined ? {} : { degradation: pair }) })
      }
    },
  }

  /** The session that the plugin attributes audits to (the latest observed). */
  let lastSession: Session | undefined
  const currentSession = (): Session | undefined => lastSession

  interface BudgetReservation {
    readonly sessionId: string
    readonly estimatedUsd: number
    released: boolean
  }
  const reservationsBySession = new Map<string, BudgetReservation[]>()
  let totalReservedUsd = 0
  const reservedForSession = (sessionId: string): number =>
    (reservationsBySession.get(sessionId) ?? []).reduce((sum, item) => sum + item.estimatedUsd, 0)
  const releaseReservation = (reservation: BudgetReservation): void => {
    if (reservation.released) return
    reservation.released = true
    totalReservedUsd = Math.max(0, totalReservedUsd - reservation.estimatedUsd)
    const list = reservationsBySession.get(reservation.sessionId)
    if (list === undefined) return
    const next = list.filter(item => item !== reservation)
    if (next.length === 0) reservationsBySession.delete(reservation.sessionId)
    else reservationsBySession.set(reservation.sessionId, next)
  }
  const reserveBudget = (sessionId: string, estimatedUsd: number): BudgetReservation => {
    const reservation: BudgetReservation = { sessionId, estimatedUsd, released: false }
    const list = reservationsBySession.get(sessionId) ?? []
    list.push(reservation)
    reservationsBySession.set(sessionId, list)
    totalReservedUsd += estimatedUsd
    return reservation
  }

  ctx.on('session/event', (session: Session, event: SessionEvent) => {
    try {
      lastSession = session
      if (event.type === 'request/header') {
        aggregator.setAttribution(
          event.data.header.config.provider,
          event.data.header.config.model,
          String(session.id),
        )
        return
      }
      if (event.type === 'assistant/message') {
        const usage = event.data.usage
        if (usage === undefined) return
        const sessionId = String(session.id)
        // The message carries the provider/model that produced it: attribute
        // the usage to that exact route instead of whatever header arrived
        // last (concurrent sessions used to cross-attribute here).
        const source = event.data.message.source
        const attribution = source.kind === 'model' ? { provider: source.provider, model: source.model } : undefined
        aggregator.recordUsage(sessionId, usage, attribution)
        checkBudgets(resolved, aggregator, sessionId, hooks, Date.now())
      }
    } catch (error) {
      logger.warn(`session "${session.id}": budget event handling failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  })

  // Soft landing before the hard block: once a capped scope reaches the warn
  // ratio, DeepSeek requests are dispatched with thinking off — the most
  // direct cost lever, since reasoning is billed as output and is on by
  // default. The hard block below keeps its exact semantics.
  let thinkingDegradeLogged = false
  // Loop-built requests arrive deep-frozen; the rewrite therefore re-dispatches
  // a shallow copy through ctx.llm.stream(). This set stops the copy from
  // recursing into this same rewrite.
  const rewritten = new WeakSet<object>()

  // The blocking seam: when a scope is blocked the model stream is
  // short-circuited with a corrective error finish instead of reaching the
  // provider. Before dispatch, a conservative USD reservation is held against
  // every capped scope so parallel in-flight streams cannot collectively pass
  // the check and then overshoot the hard cap; the reservation is released
  // when the stream ends and the actual usage lands via assistant/message.
  // Pass-through paths always call next().
  const llm = ctx.get('llm')
  if (llm !== undefined) {
    ctx.on('llm/stream', function (options: GenerateOptions, next) {
      const session = currentSession()
      // The loop stamps the owning session on the request; hand-built
      // one-shots fall back to the latest observed session (empty = no
      // session attribution, so only global daily/monthly blocks apply).
      const sessionId = options.sessionId !== undefined
        ? String(options.sessionId)
        : session === undefined ? '' : String(session.id)
      const blocked = aggregator.blockedScopesFor(sessionId)
      const enforceReservation = resolved.overLimit === 'block' || resolved.overLimit === 'degrade'
      const estimatedUsd = enforceReservation
        ? aggregator.estimateRequestCostUsd(
          options.provider,
          options.model,
          estimateRequestInputTokens(options),
          reservedOutputTokens(options),
        ) * RESERVATION_SAFETY_FACTOR
        : 0
      if (blocked.length === 0 && enforceReservation && estimatedUsd > 0) {
        const scopes: Array<{ scope: 'session' | 'daily' | 'monthly'; cap: number | null; used: number }> = [
          { scope: 'session', cap: effectiveCap(settings, resolved, 'session'), used: aggregator.sessionUsage(sessionId).costUsd + reservedForSession(sessionId) },
          { scope: 'daily', cap: effectiveCap(settings, resolved, 'daily'), used: aggregator.todayUsage().costUsd + totalReservedUsd },
          { scope: 'monthly', cap: effectiveCap(settings, resolved, 'monthly'), used: aggregator.monthUsage().costUsd + totalReservedUsd },
        ]
        const exceeded = scopes.filter(entry => entry.cap !== null && entry.cap > 0 && entry.used + estimatedUsd > entry.cap)
        if (exceeded.length > 0) {
          const capText = exceeded.map(entry => `${entry.scope} (${entry.used.toFixed(4)} used + ${estimatedUsd.toFixed(4)} reserved / ${entry.cap} USD)`).join(', ')
          const guidance = `budget reservation blocked for ${capText}: in-flight requests already reserve the remaining budget; retry after they settle or ask the user to lift/raise the cap.`
          logger.warn(`blocking llm stream: ${guidance}`)
          return blockedStream(guidance, 'BUDGET_BLOCKED')
        }
      }
      if (blocked.length === 0) {
        const warn = warnThresholdReached(resolved, aggregator, sessionId)
        if (!rewritten.has(options) && resolved.degradeThinking && warn && isDeepSeekRoute(options.provider) && options.reasoningEffort !== 'off') {
          if (!thinkingDegradeLogged) {
            thinkingDegradeLogged = true
            logger.warn('budget warn: thinking disabled (reasoningEffort=off) to slow spending before the hard budget block')
            if (session !== undefined) {
              append(session, DEGRADE_EVENT, {
                reason: 'thinking',
                from: options.reasoningEffort === undefined ? null : String(options.reasoningEffort),
                to: 'off',
              })
            }
          }
          if (Object.isFrozen(options)) {
            const copy: GenerateOptions = { ...options, reasoningEffort: 'off' as ReasoningEffortId }
            rewritten.add(copy)
            return llm.stream(copy)
          }
          options.reasoningEffort = 'off' as ReasoningEffortId
        } else if (!warn) {
          thinkingDegradeLogged = false
        }
        const inner = next()
        if (!enforceReservation || estimatedUsd <= 0) return inner
        const reservation = reserveBudget(sessionId, estimatedUsd)
        return (async function* (): AsyncGenerator<StreamChunk> {
          try {
            yield* inner
          } finally {
            releaseReservation(reservation)
          }
        })()
      }
      const caps = blocked.map(scope => {
        const cap = effectiveCap(settings, resolved, scope)
        return { scope, cap }
      })
      const capText = caps.map(entry => `${entry.scope} (${entry.cap === null ? 'unlimited' : `${entry.cap} USD`})`).join(', ')
      const guidance = degradation === undefined
        ? `budget blocked for ${capText}. Ask the user to lift the block with "/budget unblock <scope>" before continuing.`
        : `budget blocked for ${capText}. Continue with the degraded model "${degradation.to}" (or ask the user to lift the block with "/budget unblock <scope>").`
      logger.warn(`blocking llm stream: ${guidance}`)
      return blockedStream(guidance, 'BUDGET_BLOCKED')
    }, { prepend: true })
  }

  // Latency sampling: measure every model call around the stream wrapper.
  if (resolved.latency.enabled) {
    ctx.on('llm/stream', async function* (options, next) {
      const started = Date.now()
      const model = String(options.model ?? '')
      try {
        yield* await next()
      } finally {
        if (model !== '') aggregator.recordLatency(model, Date.now() - started)
      }
    })
  }

  // Service Provider — the `budget` Remote service is provided here via
  // ctx.plugin(BudgetService, ...), and the /budget command via commands.register(...).
  // The Remote service (panel + client channel). The unblock audit hook keeps
  // the transition reconstructable from the session log.
  await ctx.plugin(BudgetService, {
    aggregator,
    config: resolved,
    settings,
    sessionId: () => (lastSession === undefined ? '' : String(lastSession.id)),
    degradation: () => degradation,
    onUnblock: (scope: 'session' | 'daily' | 'monthly') => {
      const session = currentSession()
      if (session !== undefined) append(session, BLOCK_EVENT, { scope, blocked: false })
    },
  } satisfies ConstructorParameters<typeof BudgetService>[1])

  // The /budget command (optional service, fail closed).
  const commands = ctx.get('commands')
  if (commands !== undefined) {
    ctx.effect(() => commands.register(budgetCommand(ctx.get('budget') as BudgetService, resolved.outputLanguage)), 'dsh-budget: /budget command')
  }
}
