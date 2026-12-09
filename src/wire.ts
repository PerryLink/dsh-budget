/**
 * The `budget` Remote wire vocabulary: the status/setSettings/unblock
 * payload types, their zod v4 validation schemas (the strict codecs both
 * Typert faces carry), and the invocation descriptors shared verbatim by the
 * host `./typert` manifest (`src/typert.host.ts`) and the client Remote
 * contribution (`src/client/remote.ts`). One canonical source keeps the two
 * codecs from ever drifting apart.
 *
 * @module dsh-budget/wire
 */

import { z } from 'zod'
import type { InvocationDescriptor } from '@deepseek-ai/dsh-typert-protocol'

/**
 * Strict wire codec carrying BOTH published and checkout faces: the
 * `schema` field feeds the npm-published 0.1.5-rc.2 line, `create` feeds the
 * checkout 0.1.6-alpha.1+ line (schemas materialize lazily on first use).
 * Built through a variable, so neither typecheck ruler flags the other
 * face's field as excess.
 */
function strictWire<T>(typeSymbol: string, schema: T) {
  return Object.freeze({ ...{ mode: 'strict' as const, typeSymbol, schema }, create: () => schema })
}

/** The scopes a budget cap applies to. */
export const BUDGET_SCOPES = ['session', 'daily', 'monthly'] as const
export type BudgetScope = (typeof BUDGET_SCOPES)[number]

/** One scope's usage line in the panel snapshot. */
export interface ScopeLine {
  scope: BudgetScope
  /** Cap in USD; null = unlimited. */
  capUsd: number | null
  usedUsd: number
  /** usedUsd / capUsd; 0 when unlimited. */
  ratio: number
  tokens: number
  carbonKg: number
}

/** One model's usage line (today), cost-sorted. */
export interface ModelLine {
  provider: string
  model: string
  inputTokens: number
  outputTokens: number
  /** Reasoning (thinking) tokens; null when the host did not report them (never 0-by-default). */
  reasoningTokens: number | null
  costUsd: number
  carbonKg: number
  /** Latency percentiles over the kept window (ms). */
  latency: { min: number | null; p50: number | null; p95: number | null; max: number | null; samples: number }
  /** `false` when the model is unpriced: costUsd is 0 and the cost is unknown. */
  priced: boolean
}

/** One recent threshold alert (newest first). */
export interface AlertLine {
  scope: BudgetScope
  kind: 'warn' | 'over'
  at: number
  usedUsd: number
  capUsd: number
}

/** One day's usage in the per-day curve. */
export interface DayLine {
  /** Configured-time-zone calendar day key, `YYYY-MM-DD`. */
  day: string
  costUsd: number
  tokens: number
  carbonKg: number
}

/** The full panel snapshot served by `budget/status`. */
export interface BudgetStatus {
  scopes: ScopeLine[]
  models: ModelLine[]
  alerts: AlertLine[]
  blockedScopes: BudgetScope[]
  currency: { code: string; rate: number; decimals: number }
  alertsEnabled: boolean
  desktopNotifications: boolean
  /** Degradation target for the current model, when a cap blocked it. */
  degradedModel: string | null
  /** Per-day usage over the last `historyDays` days, oldest first. */
  days: DayLine[]
  /** Warn ratio the host governance uses (0..1); the tab's bar tone follows it. */
  warnRatio: number
  /** Settings tab polling interval in ms (`config.refreshIntervalMs`). */
  refreshIntervalMs: number
}

/** Strict wire schema for {@link BudgetStatus} (zod v4, both Typert faces). */
export const BUDGET_STATUS_SCHEMA = z.object({
  scopes: z.array(z.object({
    scope: z.enum(BUDGET_SCOPES),
    capUsd: z.number().nullable(),
    usedUsd: z.number(),
    ratio: z.number(),
    tokens: z.number().int(),
    carbonKg: z.number(),
  })),
  models: z.array(z.object({
    provider: z.string(),
    model: z.string(),
    inputTokens: z.number().int(),
    outputTokens: z.number().int(),
    reasoningTokens: z.number().int().nonnegative().nullable().default(null),
    costUsd: z.number(),
    carbonKg: z.number(),
    latency: z.object({
      min: z.number().int().nullable(),
      p50: z.number().int().nullable(),
      p95: z.number().int().nullable(),
      max: z.number().int().nullable(),
      samples: z.number().int(),
    }),
    priced: z.boolean(),
  })),
  alerts: z.array(z.object({
    scope: z.enum(BUDGET_SCOPES),
    kind: z.union([z.literal('warn'), z.literal('over')]),
    at: z.number().int(),
    usedUsd: z.number(),
    capUsd: z.number(),
  })),
  blockedScopes: z.array(z.enum(BUDGET_SCOPES)),
  currency: z.object({ code: z.string(), rate: z.number(), decimals: z.number().int() }),
  alertsEnabled: z.boolean(),
  desktopNotifications: z.boolean(),
  degradedModel: z.string().nullable(),
  days: z.array(z.object({
    day: z.string(),
    costUsd: z.number(),
    tokens: z.number().int(),
    carbonKg: z.number(),
  })),
  warnRatio: z.number().min(0).max(1),
  refreshIntervalMs: z.number().int().min(1000),
})

/** Strict wire schema for the optional status session id. */
export const BUDGET_SESSION_ID_SCHEMA = z.string().optional()

/**
 * The `budget/status` invocation descriptor, shared verbatim by the host
 * `TYPERT` manifest and the client `TypertRemoteContribution`. Hand-written
 * in the exact shape the Typert generator emits; validated by the typert
 * loader and the client registry at mount time. The optional `sessionId`
 * parameter matches `BudgetService.status(sessionId?)` and the client
 * `remote.budget.status(sessionId?)` — it attributes the snapshot to one
 * session and may be omitted (missing wire fields decode to `undefined`).
 */
export const BUDGET_STATUS_DESCRIPTOR = Object.freeze({
  id: 'dsh-budget#budget/status',
  service: 'budget',
  namespace: 'budget',
  method: 'status',
  invocation: Object.freeze({ kind: 'direct' }),
  parameters: Object.freeze([Object.freeze({
    name: 'sessionId',
    wire: 'sessionId',
    source: 'json',
    codec: strictWire('dsh-budget/types#SessionId', BUDGET_SESSION_ID_SCHEMA),
    acceptsUndefined: true,
  } satisfies InvocationDescriptor['parameters'][number])]),
  result: strictWire('dsh-budget/types#BudgetStatus', BUDGET_STATUS_SCHEMA),
  sourceLocation: Object.freeze({ file: 'src/wire.ts', line: 1, column: 1 }),
} as const) satisfies InvocationDescriptor

/** Strict wire schema for the runtime settings payload. */
export const BUDGET_SETTINGS_SCHEMA = z.object({
  sessionCapUsd: z.number().min(0).nullable(),
  dailyCapUsd: z.number().min(0).nullable(),
  monthlyCapUsd: z.number().min(0).nullable(),
  alertsEnabled: z.boolean(),
  desktopNotifications: z.boolean(),
})

/**
 * The `budget/setSettings` invocation descriptor: the panel edits the
 * runtime budget caps and alert switches (session-scoped runtime state, not
 * a config-file write — a reload restores the cordis.yml values).
 */
export const BUDGET_SET_SETTINGS_DESCRIPTOR = Object.freeze({
  id: 'dsh-budget#budget/setSettings',
  service: 'budget',
  namespace: 'budget',
  method: 'setSettings',
  invocation: Object.freeze({ kind: 'direct' }),
  parameters: Object.freeze([Object.freeze({
    name: 'settingsJson',
    wire: 'settingsJson',
    source: 'json',
    codec: strictWire('dsh-budget/types#BudgetSettingsJson', z.string()),
  } satisfies InvocationDescriptor['parameters'][number])]),
  result: strictWire('dsh-budget/types#BudgetStatus', BUDGET_STATUS_SCHEMA),
  sourceLocation: Object.freeze({ file: 'src/wire.ts', line: 1, column: 1 }),
} as const) satisfies InvocationDescriptor

/** Strict wire schema for the unblock request scope. */
export const BUDGET_UNBLOCK_SCOPE_SCHEMA = z.enum(BUDGET_SCOPES)

/**
 * The `budget/unblock` invocation descriptor: lift one blocked scope after
 * the user confirms (panel or `/budget unblock <scope>`).
 */
export const BUDGET_UNBLOCK_DESCRIPTOR = Object.freeze({
  id: 'dsh-budget#budget/unblock',
  service: 'budget',
  namespace: 'budget',
  method: 'unblock',
  invocation: Object.freeze({ kind: 'direct' }),
  parameters: Object.freeze([Object.freeze({
    name: 'scope',
    wire: 'scope',
    source: 'json',
    codec: strictWire('dsh-budget/types#BudgetUnblockScope', BUDGET_UNBLOCK_SCOPE_SCHEMA),
  } satisfies InvocationDescriptor['parameters'][number])]),
  result: strictWire('dsh-budget/types#BudgetStatus', BUDGET_STATUS_SCHEMA),
  sourceLocation: Object.freeze({ file: 'src/wire.ts', line: 1, column: 1 }),
} as const) satisfies InvocationDescriptor

/**
 * The canonical invocation list both Typert faces register — the host
 * manifest and the client contribution share these exact descriptor objects,
 * so the two wire codecs can never drift apart.
 */
export const BUDGET_INVOCATIONS = Object.freeze([
  BUDGET_STATUS_DESCRIPTOR,
  BUDGET_SET_SETTINGS_DESCRIPTOR,
  BUDGET_UNBLOCK_DESCRIPTOR,
])
