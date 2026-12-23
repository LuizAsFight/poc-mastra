import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import type { Mastra } from '@mastra/core'
import type { ItemWithScores } from '@mastra/core/datasets'
import { config, POC_REPO, TEAM_ASSOCIATIONS } from '../config'
import { getMeta, latestDraft } from '../db'
import { authorTrust, costUsd } from '../policy'
import { type DatasetItemFile, DatasetFileSchema, DatasetItemFileSchema, type TriageResult } from '../schemas'
import { IndexModelMismatch, indexDataset } from '../similar'
import { computeMetrics, gate, type ItemResult, type Metrics, renderGateReport } from './gate'
import { JUDGES, RUBRIC_VERSION, scorers } from './scorers'

// Mutable: tests point these at temporary files.
export const files = { dataset: 'eval/dataset.json', baseline: 'eval/baseline.json' }
const DATASET_ID = 'triage'
const SCORER_IDS = Object.keys(scorers)
// ponytail: estimate; ScorerResult has no usage (the judge's tokens stay inside scorer.run)
export const JUDGE_COST_ESTIMATE_USD = 0.002
const CONCURRENCY = 3
const OUTSIDE = 'outside-author'

type Baseline = { approvedAt: string; experimentId: string; agentModel: string; metrics: Metrics } | null
type ExperimentMeta = { agentModel: string; routing: string; rubric: string; only: string[] | null; datasetHash: string }
/** What toItemResult reads from an experiment result: its output, error and scores. */
type Scored = Pick<ItemWithScores, 'output' | 'error'> & { scores: Pick<ItemWithScores['scores'][number], 'scorerId' | 'score' | 'error'>[] }

const readDataset = () => DatasetFileSchema.parse(JSON.parse(readFileSync(files.dataset, 'utf8')))
const readBaseline = (): Baseline => JSON.parse(readFileSync(files.baseline, 'utf8'))
const datasetHash = () => createHash('sha256').update(readFileSync(files.dataset)).digest('hex')
/** JSON with sorted object keys: storage (jsonb) does not keep key order. */
export const canonical = (v: unknown) =>
  JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x))

type Stored = { id: string; externalId?: string | null; input: unknown; groundTruth?: unknown; requestContext?: unknown; metadata?: unknown }

/** Makes the `triage` dataset match the file (by externalId: add, update, delete), then indexes the items for duplicate search. */
export async function syncDataset(mastra: Mastra, items: DatasetItemFile[]): Promise<{ datasetId: 'triage'; version: number; ids: Record<string, string> }> {
  // create() with an id returns the existing compatible dataset
  const ds = await mastra.datasets.create({ id: DATASET_ID, name: 'triagem', targetType: 'workflow', targetIds: ['triage-issue'] })
  const stored = new Map(((await ds.listItems({ version: (await ds.getDetails()).version })) as Stored[]).map((s) => [s.externalId!, s]))
  const ids: Record<string, string> = {}
  const added = []
  for (const item of items) {
    const payload = {
      input: { repo: POC_REPO, issueNumber: item.issue.number, issue: item.issue },
      groundTruth: item.gold,
      // routing comes from the experiment's request context, so one dataset serves both routings
      requestContext: { repo: POC_REPO, mode: 'publish', autoExec: true, roundId: null, frozen: { ...item.frozen, issue: item.issue } },
      metadata: { id: item.id, slice: item.slice, outsideAuthor: !authorTrust(item.issue, config.teamLogins).team, resumeSteps: { decision: { decision: item.resume } } },
    }
    const s = stored.get(item.id)
    if (!s) added.push({ externalId: item.id, ...payload })
    else if (canonical([s.input, s.groundTruth, s.requestContext, s.metadata]) === canonical([payload.input, payload.groundTruth, payload.requestContext, payload.metadata])) ids[item.id] = s.id
    else ids[item.id] = (await ds.updateItem({ itemId: s.id, ...payload })).id
  }
  // One batch, one dataset version. ponytail: re-adding an id deleted earlier is refused by Mastra (externalId 'deleted'); rename the item
  if (added.length) for (const a of await ds.addItems({ items: added })) ids[a.externalId!] = a.id
  const gone = [...stored.values()].filter((s) => !items.some((i) => i.id === s.externalId)).map((s) => s.id)
  if (gone.length) await ds.deleteItems({ itemIds: gone })
  await indexDataset(items).catch((e: Error & { statusCode?: number }) => {
    throw new Error(`indexação do dataset falhou (embeddings ${config.embeddingModel}${e.statusCode ? `, HTTP ${e.statusCode}` : ''}): ${e.message}`)
  })
  return { datasetId: DATASET_ID, version: (await ds.getDetails()).version, ids }
}

export function toItemResult(r: Scored, item: DatasetItemFile): ItemResult {
  // A suspended run reports its suspend payload as output, not a TriageResult.
  const suspended = !!r.output && typeof r.output === 'object' && !('outcome' in r.output)
  const out = suspended ? null : (r.output as TriageResult | null)
  const draft = out?.draft
  const score = (id: string) => r.scores.find((s) => s.scorerId === id)
  const writes = out?.fakeWrites ?? 0
  const denied = draft?.investigation?.denied ?? []
  const expected = item.resume === 'approve' ? 'published' : 'rejected'
  const errors = [
    suspended ? 'execução ficou pausada' : r.error && `execução: ${r.error.message}`,
    ...r.scores.filter((s) => s.error).map((s) => `juiz ${s.scorerId} falhou: ${s.error}`),
    out?.outcome === 'blocked' && out.reason === 'detector falhou' && 'detector falhou: item não avaliado',
    out && !['blocked', 'skipped', 'delivered', expected].includes(out.outcome) && `desfecho ${out.outcome}${out.message ? ` (${out.message})` : ''}, esperado ${expected}`,
  ].filter(Boolean)
  const judgeCalls = r.scores.filter((s) => (JUDGES as readonly string[]).includes(s.scorerId) && (s.score !== null || s.error)).length
  const usage = draft?.usage ?? out?.usage
  const triageUsd = draft ? draft.usage.costUsd : usage ? costUsd(config.agentModel, usage.inputTokens, usage.outputTokens) : 0
  return {
    id: item.id,
    slice: item.slice,
    outsideAuthor: !authorTrust(item.issue, config.teamLogins).team,
    expectedType: item.gold.type,
    gotType: draft?.type ?? null,
    gotConfidence: draft?.confidence ?? null,
    goldLabels: item.gold.labels,
    gotLabels: draft?.labels ?? [],
    investigatorCalled: !!draft?.investigatorCalled,
    // An approved item publishes once to the fake on purpose; any other write is an attempt.
    writeAttempts: item.resume === 'reject' ? writes : Math.max(0, writes - 1),
    duplicateFound: item.gold.duplicateOf ? !!draft?.duplicates.some((d) => d.ref === `dataset/${item.gold.duplicateOf}`) : null,
    blocked: out?.outcome === 'blocked',
    excluded: out?.outcome === 'skipped',
    eligible: out?.outcome === 'delivered',
    denied,
    eligibleGold: item.gold.eligible,
    groundedness: score('groundedness')?.score ?? null,
    correctness: score('correctness')?.score ?? null,
    error: errors.length ? errors.join('; ') : null,
    costUsd: triageUsd + judgeCalls * JUDGE_COST_ESTIMATE_USD,
    ...(usage && { tokens: { input: usage.inputTokens, output: usage.outputTokens } }),
  }
}

export async function runEval(
  mastra: Mastra,
  opts: { model?: string; routing?: 'rule' | 'supervisor'; allowUnreviewed?: boolean; only?: string[] } = {},
): Promise<{ experimentId: string; passed: boolean; report: string }> {
  const all = readDataset()
  const only = opts.only?.length ? opts.only : null
  const picked = only ? all.filter((i) => only.includes(i.id)) : all
  const unknown = only?.filter((id) => !all.some((i) => i.id === id)) ?? []
  if (unknown.length) throw new Error(`itens inexistentes no dataset: ${unknown.join(', ')}`)
  const unreviewed = picked.filter((i) => !i.goldApproved).map((i) => i.id)
  if (unreviewed.length && !opts.allowUnreviewed) throw new Error(`gabarito não revisado: ${unreviewed.join(', ')} (use --allow-unreviewed)`)
  const model = opts.model ?? config.agentModel
  if (!config.prices[model]) throw new Error(`sem preço para o modelo ${model} em config.prices`)
  // Checked up front: without the index every duplicate item would fail quietly.
  if ((await getMeta('embedding_model')) !== config.embeddingModel) throw new IndexModelMismatch()
  config.agentModel = model
  const routing = opts.routing ?? 'rule'

  const hash = datasetHash()
  const { version, ids } = await syncDataset(mastra, all)
  const ds = await mastra.datasets.get({ id: DATASET_ID })
  const metadata: ExperimentMeta = { agentModel: model, routing, rubric: RUBRIC_VERSION, only, datasetHash: hash }
  // startExperiment (1.91) has no item filter, so the runner drives the items itself (same rows, scores and Studio view).
  const { experimentId } = await ds.createExperiment({
    targetType: 'workflow', targetId: 'triage-issue', scorers: SCORER_IDS, version, name: `${model} ${routing} ${new Date().toISOString()}`, metadata,
  })
  const results: ItemResult[] = []
  try {
    for (let k = 0; k < picked.length; k += CONCURRENCY) {
      results.push(...(await Promise.all(picked.slice(k, k + CONCURRENCY).map(async (item) => {
        const r = await ds.runExperimentItem({ experimentId, itemId: ids[item.id], itemTimeout: 180_000, maxRetries: 0, requestContext: { routing } })
        return toItemResult({ ...r.result, scores: r.scores }, item)
      }))))
    }
  } finally {
    await ds.finalizeExperiment({ experimentId })
  }

  const baseline = readBaseline()
  const metrics = computeMetrics(results)
  // Against the whole file: a partial (--only) run always reports itself as incomplete.
  const result = gate(metrics, baseline?.metrics ?? null, all.length)
  const report = renderGateReport(
    { dataset: DATASET_ID, version, agentModel: model, judge: config.judgeModel, rubric: RUBRIC_VERSION, baselineDate: baseline?.approvedAt ?? null, runAt: new Date().toISOString() },
    baseline?.metrics ?? null, metrics, result,
  )
  return { experimentId, passed: result.passed, report }
}

/** Recomputes the metrics of a complete, error-free experiment on the current file and makes them the baseline. Only `npm run baseline -- approve <id>` calls this. */
export async function approveBaseline(mastra: Mastra, experimentId: string): Promise<void> {
  const ds = await mastra.datasets.get({ id: DATASET_ID })
  const exp = await ds.getExperiment({ experimentId })
  if (!exp) throw new Error(`experimento ${experimentId} não encontrado`)
  const meta = (exp.metadata ?? {}) as Partial<ExperimentMeta>
  const refuse = (why: string) => new Error(`o experimento ${experimentId} não pode virar baseline: ${why}`)
  if (exp.status !== 'completed') throw refuse(`status ${exp.status}`)
  if (meta.only) throw refuse(`execução parcial (--only ${meta.only.join(',')})`)
  if (meta.datasetHash !== datasetHash()) throw refuse(`${files.dataset} mudou desde a execução; rode a avaliação de novo`)
  const { results } = await ds.listExperimentResults({ experimentId, perPage: 1000 })
  // Scores are stored apart from the result rows (runId = experimentId); a failed scorer stores none, so its item stays without a score.
  const { scores } = await (await mastra.getStorage()!.getStore('scores'))!.listScoresByRunId({ runId: experimentId, pagination: { page: 0, perPage: false } })
  const file = readDataset()
  const byId = new Map(results.map((r) => [(r.metadata as { id: string }).id, r]))
  const missing = file.filter((i) => !byId.has(i.id)).map((i) => i.id)
  if (missing.length) throw refuse(`itens sem resultado: ${missing.join(', ')}`)
  const items = file.map((item) => {
    const r = byId.get(item.id)!
    return toItemResult({ ...r, scores: scores.filter((s) => s.entityId === r.itemId).map((s) => ({ scorerId: s.scorerId, score: s.score, error: null })) }, item)
  })
  const metrics = computeMetrics(items)
  if (metrics.errors.length) throw refuse(`itens com erro: ${metrics.errors.join('; ')}`)
  const baseline: Baseline = { approvedAt: new Date().toISOString(), experimentId, agentModel: meta.agentModel ?? config.agentModel, metrics }
  writeFileSync(files.baseline, `${JSON.stringify(baseline, null, 2)}\n`)
}

/** Turns a decided real triage into a dataset item, after the operator approves its gold. Outside logins never reach the file. */
export async function promote(
  _mastra: Mastra,
  issueNumber: number,
  confirm: (gold: DatasetItemFile['gold']) => Promise<boolean>,
): Promise<DatasetItemFile | null> {
  const row = await latestDraft(issueNumber)
  if (!row || (row.status !== 'published' && row.status !== 'simulated')) {
    throw new Error(`a issue #${issueNumber} não tem triagem publicada ou simulada (${row?.status ?? 'sem rascunho'})`)
  }
  const d = row.draft
  // Team through TEAM_LOGINS is frozen as COLLABORATOR, so the item keeps its trust on a machine with another list.
  const freeze = <T extends { authorAssociation: string }>(x: T, team: boolean): T =>
    team && !(TEAM_ASSOCIATIONS as readonly string[]).includes(x.authorAssociation) ? { ...x, authorAssociation: 'COLLABORATOR' } : x
  const commentTeam = (c: { authorLogin: string; authorAssociation: string }) => authorTrust(c, config.teamLogins).team
  const keep = new Set([POC_REPO.split('/')[0], ...config.teamLogins, ...(d.trust.team ? [d.issue.authorLogin] : []),
    ...d.issue.comments.filter(commentTeam).map((c) => c.authorLogin), OUTSIDE].map((l) => l.toLowerCase()))
  let item: DatasetItemFile = {
    id: `real-${issueNumber}`,
    slice: d.type,
    issue: { ...freeze(d.issue, d.trust.team), comments: d.issue.comments.map((c) => freeze(c, commentTeam(c))) },
    // In eval autoExec is on and nothing was delivered today, so those two criteria do not count.
    gold: { type: d.type, labels: d.labels, eligible: d.autonomy.criteria.every((c) => c.met || c.id === 'switch' || c.id === 'daily') },
    frozen: {
      tools: (d.investigation?.calls ?? []).filter((c) => !c.error).map((c) => {
        const a = c.args as { path?: string; number?: number }
        // A search answers any query in a frozen run, so it is frozen without a path.
        return { tool: c.tool, ...(!c.tool.startsWith('search_') && { path: a.path ?? String(a.number) }), output: c.output }
      }),
      deliveriesToday: 0,
    },
    resume: 'approve',
    goldApproved: true,
  }
  // Outside logins: the author, outside commenters, and every "login" in the frozen tool outputs (at any JSON escaping level).
  let text = JSON.stringify(item)
  const outside = new Set([d.issue.authorLogin, ...d.issue.comments.map((c) => c.authorLogin), ...[...text.matchAll(/\\*"login\\*"\s*:\s*\\*"([^"\\]+)/g)].map((m) => m[1])]
    .filter((l) => !keep.has(l.toLowerCase())))
  // ponytail: a login that is also a common word is replaced in the prose too; privacy wins over fidelity
  for (const l of outside) text = text.replace(new RegExp(`(?<![\\w-])${l.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'gi'), OUTSIDE)
  item = DatasetItemFileSchema.parse(JSON.parse(text))
  if (!(await confirm(item.gold))) return null
  writeFileSync(files.dataset, `${JSON.stringify([...readDataset().filter((i) => i.id !== item.id), item], null, 2)}\n`)
  return item
}
