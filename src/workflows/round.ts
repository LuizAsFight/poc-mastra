import { randomBytes } from 'node:crypto'
import type { Mastra } from '@mastra/core'
import { RequestContext } from '@mastra/core/request-context'
import { createStep, createWorkflow } from '@mastra/core/workflows'
import { z } from 'zod'
import { config, logger, MSG, POC_REPO } from '../config'
import { finishRound, lastTriagedVersion, markTriaged, recordFailure, startRound } from '../db'
import { github } from '../github'
import { costUsd, freeRule } from '../policy'
import {
  CriterionSchema, DraftSchema, type Draft, ExecutionPackageSchema, type Issue, IssueSchema, type RoundContext, RoundContextSchema, SkipReasonSchema,
  type SkipReason, VerdictSchema,
} from '../schemas'
import { pretriage } from './triage'

/** What the round report shows of a draft: its autonomy criteria ("Destaques"). */
const HighlightSchema = z.object({
  number: z.number().int(),
  title: z.string(),
  type: DraftSchema.shape.type,
  trust: DraftSchema.shape.trust,
  criteria: z.array(CriterionSchema),
})
export type Highlight = z.infer<typeof HighlightSchema>

export const RoundReportSchema = z.object({
  roundId: z.string(),
  traceId: z.string().optional(),
  startedAt: z.string(),
  finishedAt: z.string(),
  durationMs: z.number(),
  since: z.string().nullable(),
  mode: RoundContextSchema.shape.mode,
  autoExec: z.boolean(),
  collected: z.number().int(),
  abnormal: z.boolean(),
  deferredByLimit: z.number().int(),
  deferredByCost: z.number().int(),
  skipped: z.record(SkipReasonSchema, z.array(z.number().int())),
  nearDuplicates: z.array(z.object({ number: z.number().int(), of: z.string(), score: z.number() })),
  batchCalls: z.number().int(),
  batchCostUsd: z.number(),
  pretriageFailed: z.boolean(),
  triaged: z.number().int(),
  blocked: z.array(z.object({ number: z.number().int(), excerpt: z.string() })),
  waiting: z.array(HighlightSchema),
  eligible: z.array(HighlightSchema.extend({ pkg: ExecutionPackageSchema })),
  failed: z.array(z.number().int()),
  // Failed config.maxAttempts times at this version: recorded as triaged, left to the operator.
  gaveUp: z.array(z.number().int()),
  costUsd: z.number(),
  ceilingUsd: z.number(),
})
export type RoundReport = z.infer<typeof RoundReportSchema>
const SkippedRound = z.object({ skipped: z.literal(true), reason: z.string() })
export type RoundResult = { runId: string; status: string; result?: RoundReport | z.infer<typeof SkippedRound>; error?: Error }

export function roundTotalsOk(r: RoundReport): boolean {
  const skipped = Object.values(r.skipped).reduce((a, l) => a + l.length, 0)
  const parts = [r.nearDuplicates, r.blocked, r.waiting, r.eligible, r.failed, r.gaveUp].reduce((a, l) => a + l.length, 0)
  return r.collected === r.deferredByLimit + r.deferredByCost + skipped + parts
}

/** Our own reads can lag GitHub's clock; the 'unchanged' rule drops what the margin collects twice. */
const WATERMARK_MARGIN_MS = 60_000

// ponytail: in-process budget; up to concurrency-1 triages already running can overshoot the ceiling
const spent = new Map<string, number>()

const LockOut = z.object({ roundId: z.string(), startedAt: z.string(), since: z.string().nullable() })
const lock = createStep({
  id: 'lock',
  inputSchema: z.object({}),
  outputSchema: LockOut,
  execute: async ({ runId, bail }) => {
    const now = new Date()
    const r = await startRound(runId, now)
    if (!r.ok) {
      logger.warn(`rodada ${runId} pulada: ${MSG.overlap}`)
      return bail({ skipped: true as const, reason: MSG.overlap })
    }
    return { roundId: runId, startedAt: now.toISOString(), since: r.since?.toISOString() ?? null }
  },
})

const Stamp = z.object({ number: z.number().int(), updatedAt: z.string() })
const CollectOut = LockOut.extend({
  issues: z.array(IssueSchema),
  deferred: z.array(Stamp),
  freeSkips: z.array(z.object({ number: z.number().int(), reason: SkipReasonSchema })),
  collected: z.number().int(),
  abnormal: z.boolean(),
})
const collect = createStep({
  id: 'collect',
  inputSchema: LockOut,
  outputSchema: CollectOut,
  execute: async ({ inputData: l }) => {
    // One entry per issue (the latest version), oldest first.
    const latest = new Map<number, Issue>()
    for (const i of await github.listIssuesSince(l.since ? new Date(l.since) : null)) {
      const seen = latest.get(i.number)
      if (!seen || Date.parse(i.updatedAt) > Date.parse(seen.updatedAt)) latest.set(i.number, i)
    }
    const all = [...latest.values()].sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt))
    const abnormal = all.length > config.abnormalVolume
    if (abnormal) logger.warn(`${MSG.abnormalVolume}: ${all.length} issues na rodada ${l.roundId}`)
    // Free rules first: what is already triaged (or a PR, a bot…) never takes one of the round's slots.
    const freeSkips: z.infer<typeof CollectOut>['freeSkips'] = []
    const rest: Issue[] = []
    for (const i of all) {
      const reason = freeRule(i, await lastTriagedVersion(i.number))
      if (!reason) rest.push(i)
      else {
        freeSkips.push({ number: i.number, reason })
        await markTriaged(i.number, i.updatedAt, { reason })
      }
    }
    const issues = rest.slice(0, config.roundLimit)
    const deferred = rest.slice(config.roundLimit).map(({ number, updatedAt }) => ({ number, updatedAt }))
    return { ...l, issues, deferred, freeSkips, collected: all.length, abnormal }
  },
})

const PreOut = z.object({
  verdicts: z.array(z.object({ number: z.number().int(), verdict: VerdictSchema })),
  costUsd: z.number(),
  batchCalls: z.number().int(),
  failed: z.boolean(),
})
const pre = createStep({
  id: 'pre',
  inputSchema: CollectOut,
  outputSchema: PreOut,
  execute: async ({ inputData: c, mastra, requestContext, tracingContext }) => {
    const p = await pretriage(c.issues, { mastra, requestContext, tracingContext })
    // A junk version never needs the model again, even if a held-back watermark collects it twice.
    for (const i of c.issues) {
      const v = p.get(i.number)
      if (v?.kind === 'skip') await markTriaged(i.number, i.updatedAt, { reason: v.reason, detail: v.detail })
    }
    const cost = costUsd(config.agentModel, p.usage.inputTokens, p.usage.outputTokens)
    spent.set(c.roundId, cost)
    return { verdicts: c.issues.map((i) => ({ number: i.number, verdict: p.get(i.number)! })), costUsd: cost, batchCalls: p.batchCalls, failed: p.failed }
  },
})

const Item = z.object({ roundId: z.string(), issue: IssueSchema, verdict: VerdictSchema })
const Outcome = z.object({
  number: z.number().int(),
  updatedAt: z.string(),
  outcome: z.enum(['waiting', 'near-duplicate', 'blocked', 'eligible', 'failed', 'gave-up', 'deferred-cost']),
  costUsd: z.number(),
  runId: z.string().optional(),
  excerpt: z.string().optional(),
  of: z.string().optional(),
  score: z.number().optional(),
  highlight: HighlightSchema.optional(),
  pkg: ExecutionPackageSchema.optional(),
})
type Outcome = z.infer<typeof Outcome>
const highlight = (d: Draft): Highlight => ({ number: d.issue.number, title: d.issue.title, type: d.type, trust: d.trust, criteria: d.autonomy.criteria })

const startTriage = createStep({
  id: 'start-triage',
  inputSchema: Item,
  outputSchema: Outcome,
  execute: async ({ inputData: { roundId, issue, verdict }, mastra, requestContext }) => {
    const base = { number: issue.number, updatedAt: issue.updatedAt, costUsd: 0 }
    if ((spent.get(roundId) ?? 0) >= config.roundCostCeilingUsd) return { ...base, outcome: 'deferred-cost' as const }
    const runId = randomBytes(16).toString('hex')
    const ctx = RoundContextSchema.parse(Object.fromEntries(requestContext.entries()))
    const out = (o: Omit<Outcome, 'number' | 'updatedAt' | 'runId'>): Outcome => {
      spent.set(roundId, (spent.get(roundId) ?? 0) + o.costUsd)
      return { ...base, runId, ...o }
    }
    const fail = async (why: string): Promise<Outcome> => {
      logger.child({ triageId: runId }).error(`rodada ${roundId}: triagem da #${issue.number} falhou: ${why}`)
      spent.set(roundId, (spent.get(roundId) ?? 0) + config.failedTriageEstimateUsd) // a failed run reports no usage
      if ((await recordFailure(issue.number, issue.updatedAt)) < config.maxAttempts) return { ...base, runId, outcome: 'failed' }
      // Give up on this version: it no longer holds the watermark; an edit brings it back.
      await markTriaged(issue.number, issue.updatedAt, { reason: 'gave-up', detail: `falhou ${config.maxAttempts} vezes; triagem manual` })
      return { ...base, runId, outcome: 'gave-up' }
    }
    try {
      const run = await mastra.getWorkflow('triage-issue').createRun({ runId })
      const r: any = await run.start({
        inputData: { repo: POC_REPO, issueNumber: issue.number, issue, verdict },
        requestContext: new RequestContext([...Object.entries(ctx), ['roundId', roundId]]) as any,
        tracingOptions: { traceId: runId, metadata: { issue: issue.number, roundId } },
      })
      if (r.status === 'suspended') {
        const d: Draft = r.suspendPayload.decision.draft
        return verdict.kind === 'near-duplicate'
          ? out({ outcome: 'near-duplicate', costUsd: d.usage.costUsd, of: verdict.duplicate.ref, score: verdict.duplicate.score })
          : out({ outcome: 'waiting', costUsd: d.usage.costUsd, highlight: highlight(d) })
      }
      if (r.status === 'success' && r.result.outcome === 'blocked') {
        // ponytail: a blocked triage's detector tokens (~1k) are not counted in the round cost
        return out({ outcome: 'blocked', costUsd: 0, excerpt: r.result.excerpt || r.result.reason || '' })
      }
      if (r.status === 'success' && r.result.outcome === 'delivered') {
        const d: Draft = r.result.draft
        return out({ outcome: 'eligible', costUsd: d.usage.costUsd, highlight: highlight(d), pkg: r.result.pkg })
      }
      return fail(`terminou em ${r.status}: ${r.error?.message ?? r.result?.outcome}`)
    } catch (e) {
      return fail((e as Error).message)
    }
  },
})

const report = createStep({
  id: 'report',
  inputSchema: z.array(Outcome),
  outputSchema: RoundReportSchema,
  execute: async ({ inputData: outs, getStepResult, requestContext, tracingContext }) => {
    const c = getStepResult<z.infer<typeof CollectOut>>('collect')
    const p = getStepResult<z.infer<typeof PreOut>>('pre')
    const ctx = RoundContextSchema.parse(Object.fromEntries(requestContext.entries()))
    const skipped = Object.fromEntries(SkipReasonSchema.options.map((r) => [r, [] as number[]])) as Record<SkipReason, number[]>
    for (const s of c.freeSkips) skipped[s.reason].push(s.number)
    for (const v of p.verdicts) if (v.verdict.kind === 'skip') skipped[v.verdict.reason].push(v.number)
    const of = (k: Outcome['outcome']) => outs.filter((o) => o.outcome === k)
    const held = [...c.deferred, ...of('failed'), ...of('deferred-cost')]
    const watermark = new Date(Math.min(Date.parse(c.startedAt), ...held.map((h) => Date.parse(h.updatedAt))) - WATERMARK_MARGIN_MS)
    const finished = new Date()
    const traceId = tracingContext?.currentSpan?.externalTraceId // a scheduled fire has its own trace id
    const r: RoundReport = {
      roundId: c.roundId,
      ...(traceId && { traceId }),
      startedAt: c.startedAt,
      finishedAt: finished.toISOString(),
      durationMs: finished.getTime() - Date.parse(c.startedAt),
      since: c.since,
      mode: ctx.mode,
      autoExec: ctx.autoExec,
      collected: c.collected,
      abnormal: c.abnormal,
      deferredByLimit: c.deferred.length,
      deferredByCost: of('deferred-cost').length,
      skipped,
      nearDuplicates: of('near-duplicate').map((o) => ({ number: o.number, of: o.of!, score: o.score! })),
      batchCalls: p.batchCalls,
      batchCostUsd: p.costUsd,
      pretriageFailed: p.failed,
      triaged: outs.filter((o) => o.outcome !== 'deferred-cost' && o.outcome !== 'near-duplicate').length,
      blocked: of('blocked').map((o) => ({ number: o.number, excerpt: o.excerpt ?? '' })),
      waiting: of('waiting').map((o) => o.highlight!),
      eligible: of('eligible').map((o) => ({ ...o.highlight!, pkg: o.pkg! })),
      failed: of('failed').map((o) => o.number),
      gaveUp: of('gave-up').map((o) => o.number),
      costUsd: p.costUsd + outs.reduce((a, o) => a + o.costUsd, 0),
      ceilingUsd: config.roundCostCeilingUsd,
    }
    await finishRound(c.roundId, { status: 'completed', watermark, report: r })
    spent.delete(c.roundId)
    logger.info(`rodada ${c.roundId}: ${r.collected} coletadas, ${r.waiting.length} aguardando, US$ ${r.costUsd.toFixed(3)}`)
    return r
  },
})

export const triageRound = createWorkflow({
  id: 'triage-round',
  inputSchema: z.object({}),
  outputSchema: RoundReportSchema.or(SkippedRound),
  requestContextSchema: RoundContextSchema,
  schedule: {
    cron: config.roundCron,
    timezone: config.timezone,
    inputData: {},
    requestContext: { repo: POC_REPO, mode: config.publishMode, routing: 'rule', autoExec: config.autoExec },
  },
  options: {
    // Boot recovery must not re-drive a round left 'running': it would overlap the next one and triage twice.
    autoRestartActiveRuns: false,
    onError: async ({ runId, error }) => {
      logger.error(`rodada ${runId} falhou: ${error?.message}`)
      spent.delete(runId)
      await finishRound(runId, { status: 'failed' })
    },
  },
})
  .then(lock)
  .then(collect)
  .then(pre)
  .map(async ({ inputData, getStepResult }) => {
    const c = getStepResult<z.infer<typeof CollectOut>>('collect')
    return inputData.verdicts
      .filter((v) => v.verdict.kind !== 'skip')
      .map((v) => ({ roundId: c.roundId, issue: c.issues.find((i) => i.number === v.number)!, verdict: v.verdict }))
  })
  .foreach(startTriage, { concurrency: config.concurrency })
  .then(report)
  .commit()

export async function runRound(mastra: Mastra, overrides: Partial<RoundContext> = {}): Promise<RoundResult> {
  const runId = randomBytes(16).toString('hex')
  const ctx: RoundContext = { repo: POC_REPO, mode: config.publishMode, routing: 'rule', autoExec: config.autoExec, ...overrides }
  const run = await mastra.getWorkflow('triage-round').createRun({ runId })
  const r: any = await run.start({ inputData: {}, requestContext: new RequestContext(Object.entries(ctx)) as any, tracingOptions: { traceId: runId } })
  return { runId, status: r.status, result: r.result, error: r.error }
}
