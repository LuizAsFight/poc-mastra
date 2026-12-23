import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { parseArgs } from 'node:util'
import { RequestContext } from '@mastra/core/request-context'
import { closeGithubMcp } from './agents'
import { config, POC_REPO } from './config'
import { closeDb, lastRound, latestDraft } from './db'
import { approveBaseline, promote, runEval } from './eval/run'
import { mastra } from './mastra'
import { draftSteps, renderDecision, renderDraft, renderRound, traceUrl } from './render'
import type { Draft, TriageResult } from './schemas'
import { reindex } from './similar'
import { type RoundReport, runRound } from './workflows/round'
import { approveIssue, editIssue, rejectIssue } from './workflows/triage'

const DATASET = 'eval/dataset.json'
const REFUSED = `recusado: só ${POC_REPO} é triado`

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    publish: { type: 'boolean', default: false },
    supervisor: { type: 'boolean', default: false },
    force: { type: 'boolean', default: false },
    labels: { type: 'string' },
    'comment-file': { type: 'string' },
    reason: { type: 'string' },
    'allow-unreviewed': { type: 'boolean', default: false },
    model: { type: 'string' },
    only: { type: 'string' },
  },
})
const [cmd, arg, arg2] = positionals

type Run = { status: string; result?: TriageResult; suspendPayload?: any; error?: unknown }
const errText = (e: unknown) => (e instanceof Error ? e.message : typeof e === 'object' && e && 'message' in e ? String(e.message) : String(e))
const number = (s: string | undefined) => {
  if (!s || !/^\d+$/.test(s)) throw new Error(`informe o número da issue (recebido: ${s ?? 'nada'})`)
  return Number(s)
}
/** `12`, `owner/repo#12` or `https://github.com/owner/repo/issues/12`. */
function parseRef(s = ''): { repo: string; n: number } {
  const m = s.match(/^(?:https:\/\/github\.com\/)?(?:([\w.-]+\/[\w.-]+)(?:#|\/issues\/))?(\d+)$/)
  if (!m) throw new Error(`referência de issue inválida: ${s || '(nenhuma)'}`)
  return { repo: m[1] ?? POC_REPO, n: Number(m[2]) }
}

/** Prints a triage run (suspended draft or final outcome); returns the exit code. */
function show(r: Run, traceId?: string, n?: number): number {
  if (r.status === 'suspended') {
    const { draft, error } = r.suspendPayload.decision as { draft: Draft; error?: string }
    console.log(renderDraft(draft, draftSteps(draft), traceUrl(traceId ?? draft.traceId ?? draft.runId), error))
    return 0
  }
  if (r.status === 'success' && r.result) {
    console.log(renderDecision(r.result, traceUrl(traceId ?? r.result.draft?.traceId ?? r.result.runId), n))
    return r.result.outcome === 'refused' ? 1 : 0
  }
  console.error(`✗ a triagem terminou em ${r.status}: ${errText(r.error)}`)
  return 1
}

function editInEditor(d: Draft): { labels?: string[]; comment?: string } {
  const file = join(mkdtempSync(join(tmpdir(), 'triage-')), `issue-${d.issue.number}.md`)
  writeFileSync(file, `labels: ${d.labels.join(', ')}\n${d.comment}\n`)
  // Through the shell, so an EDITOR with arguments (`code --wait`) works.
  spawnSync(`${process.env.EDITOR || 'vi'} ${JSON.stringify(file)}`, { shell: true, stdio: 'inherit' })
  const [first, ...rest] = readFileSync(file, 'utf8').split('\n')
  return { labels: first.replace(/^labels:/, '').split(','), comment: rest.join('\n') }
}

/** a / e / r on a TTY until the draft leaves the suspended state. */
async function decideInteractively(n: number, r: Run): Promise<number> {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    for (;;) {
      const a = (await rl.question('› ')).trim().toLowerCase()
      const draft: Draft = r.suspendPayload.decision.draft
      if (a === 'a') r = await approveIssue(mastra, n)
      else if (a === 'r') r = await rejectIssue(mastra, n, { reason: (await rl.question('motivo (opcional): ')).trim() || undefined })
      else if (a === 'e') {
        rl.pause()
        r = await editIssue(mastra, n, editInEditor(draft))
        rl.resume()
      } else continue
      const code = show(r, undefined, n)
      if (r.status !== 'suspended') return code
    }
  } finally {
    rl.close()
  }
}

async function triage(): Promise<number> {
  const { repo, n } = parseRef(arg)
  const runId = randomBytes(16).toString('hex')
  const ctx = { repo: POC_REPO, mode: values.publish ? 'publish' : config.publishMode, routing: values.supervisor ? 'supervisor' : 'rule', autoExec: config.autoExec, roundId: null }
  let r: Run
  try {
    const run = await mastra.getWorkflow('triage-issue').createRun({ runId })
    r = (await run.start({
      inputData: { repo: repo as typeof POC_REPO, issueNumber: n, force: values.force },
      requestContext: new RequestContext(Object.entries(ctx) as any),
      tracingOptions: { traceId: runId },
    })) as Run
  } catch (e) {
    if (repo !== POC_REPO) return console.error(REFUSED), 1
    throw e
  }
  const code = show(r, runId, n)
  return r.status === 'suspended' && process.stdin.isTTY && process.stdout.isTTY ? decideInteractively(n, r) : code
}

function showRound(id: string, status: string, report: unknown): number {
  // Only a traced round links its trace (a scheduled fire has its own id, recorded in the report).
  if (report) return console.log(renderRound(report as RoundReport, (report as RoundReport).traceId && traceUrl((report as RoundReport).traceId!))), 0
  console.log(`rodada ${id}: ${status}${status === 'failed' ? ' — o marco não avançou; as issues voltam na próxima rodada' : ''}`)
  return status === 'failed' ? 1 : 0
}

async function main(): Promise<number> {
  switch (cmd) {
    case 'round': {
      const r = await runRound(mastra, { mode: values.publish ? 'publish' : config.publishMode, routing: values.supervisor ? 'supervisor' : 'rule' })
      const out = r.result
      if (r.status === 'success' && out && 'reason' in out) return console.log(`rodada pulada: ${out.reason}`), 0
      if (r.status === 'success') return showRound(r.runId, 'completed', out)
      console.error(`✗ rodada ${r.runId} falhou: ${errText(r.error)}`)
      return showRound(r.runId, 'failed', null)
    }
    case 'triage':
      return triage()
    case 'draft': {
      const row = await latestDraft(number(arg))
      if (!row) return console.error(`nenhum rascunho para a #${arg}`), 1
      if (row.status !== 'pending') return console.log(`#${arg}: rascunho ${row.status}${row.publishedUrl ? ` · ${row.publishedUrl}` : ''}`), 0
      return console.log(renderDraft(row.draft, draftSteps(row.draft), traceUrl(row.draft.traceId ?? row.triageId))), 0
    }
    case 'approve':
      return show(await approveIssue(mastra, number(arg)), undefined, number(arg))
    case 'edit': {
      const comment = values['comment-file'] ? readFileSync(values['comment-file'], 'utf8') : undefined
      return show(await editIssue(mastra, number(arg), { labels: values.labels?.split(','), comment }), undefined, number(arg))
    }
    case 'reject':
      return show(await rejectIssue(mastra, number(arg), { reason: values.reason }), undefined, number(arg))
    case 'report': {
      const r = await lastRound(arg, !arg)
      if (!r) return console.error(arg ? `rodada ${arg} não encontrada` : 'nenhuma rodada ainda'), 1
      return showRound(r.id, r.status, r.report)
    }
    case 'eval': {
      const r = await runEval(mastra, {
        model: values.model, routing: values.supervisor ? 'supervisor' : 'rule', allowUnreviewed: values['allow-unreviewed'], only: values.only?.split(','),
      })
      console.log(`${r.report}\nexperimento: ${r.experimentId}`)
      return r.passed ? 0 : 1
    }
    case 'baseline': {
      if (arg !== 'approve' || !arg2) return console.error('uso: npm run baseline -- approve <experimentId>'), 1
      await approveBaseline(mastra, arg2)
      return console.log(`baseline aprovada: experimento ${arg2}`), 0
    }
    case 'promote': {
      const rl = createInterface({ input: process.stdin, output: process.stdout })
      try {
        const item = await promote(mastra, number(arg), async (gold) => {
          console.log(JSON.stringify(gold, null, 2))
          return /^s/i.test((await rl.question('Aprovar gabarito? (s/N) ')).trim())
        })
        return console.log(item ? `item ${item.id} adicionado a ${DATASET}` : 'nada mudou'), 0
      } finally {
        rl.close()
      }
    }
    case 'reindex': {
      const items = existsSync(DATASET) ? JSON.parse(readFileSync(DATASET, 'utf8')) : []
      console.log(await reindex(items))
      return 0
    }
    default:
      console.error(`comando desconhecido: ${cmd ?? '(nenhum)'}`)
      return 1
  }
}

let code = 1
try {
  code = await main()
} catch (e) {
  console.error(`✗ ${errText(e)}`)
}
// The MCP child (docker) and the pools would keep the process alive; traces flush on shutdown.
await closeGithubMcp().catch(() => {})
await mastra.shutdown().catch(() => {})
await closeDb().catch(() => {})
process.exit(code)
