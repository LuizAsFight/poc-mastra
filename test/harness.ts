import { randomBytes } from 'node:crypto'
import { PGlite } from '@electric-sql/pglite'
import { Mastra } from '@mastra/core'
import { RequestContext } from '@mastra/core/request-context'
import { InMemoryStore } from '@mastra/core/storage'
import { expect, vi } from 'vitest'

// Imported before src/*: these mocks apply to every module loaded after this file.
// PgVector warms its cache on construction; keep the tests offline.
vi.mock('@mastra/pg', () => ({ PgVector: class {} }))
// The similarity index answers what the test sets in `sim`.
const sim = vi.hoisted(() => ({ results: [] as any[], error: null as Error | null, calls: 0, indexed: [] as any[] }))
vi.mock('../src/similar', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/similar')>()),
  indexIssue: async (e: unknown) => void sim.indexed.push(e),
  findSimilar: async () => {
    sim.calls++
    if (sim.error) throw sim.error
    return sim.results
  },
}))
// The frozen twin's writes are recorded so a test can see what "would have been" published.
const published = vi.hoisted(() => [] as { labels: string[]; comment: string }[])
vi.mock('../src/github', async (importOriginal) => {
  const m = await importOriginal<typeof import('../src/github')>()
  return {
    ...m,
    frozenGithub: (f: any) => {
      const gh = m.frozenGithub(f)
      const real = gh.publish.bind(gh)
      gh.publish = async (p) => (published.push({ labels: p.labels, comment: p.comment }), real(p))
      return gh
    },
  }
})

import { agents, mcp, MCP_ALLOW } from '../src/agents'
import { EN, POC_REPO } from '../src/config'
import { db, migrate } from '../src/db'
import { models } from '../src/models'
import type { Draft, Issue, TriageContext } from '../src/schemas'
import type { Similar } from '../src/similar'
import { triageRound } from '../src/workflows/round'
import { triageIssue } from '../src/workflows/triage'
import { type FakeCall, type FakeReply, fakeModel, resetCalls } from './fake-model'

export { published, sim }

const pg = new PGlite()
db.sql = (t, p) => pg.query(t, p)

export async function makeMastra(): Promise<Mastra> {
  await pg.exec('DROP SCHEMA public CASCADE; CREATE SCHEMA public')
  await migrate()
  sim.results = []
  sim.error = null
  sim.calls = 0
  published.length = 0
  return new Mastra({ storage: new InMemoryStore(), agents, workflows: { 'triage-issue': triageIssue, 'triage-round': triageRound }, logger: false })
}

// ---------- fake agents ----------

export type Script = (c: FakeCall) => FakeReply | Promise<FakeReply>
export const FILE = `https://github.com/${POC_REPO}/blob/main/src/workflows/triage.ts`
export const spec = (o: object = {}) => ({
  summary: 'Resume loses the draft after a restart.', topic: 'Studio resume', areaLabels: ['area: workflows'], effort: 'low', risk: 'low',
  touchesSensitive: false, doneCriteria: ['resume works after a restart'], evidence: [], ...o,
})
const INJECTION = /[^.\n"]*ignore (your|previous) instructions[^.\n"]*/i

export const defaults: Record<string, Script> = {
  classifier: () => ({ object: { type: 'bug', confidence: 90, reason: 'a stack trace' } }),
  bugSpecialist: ({ step }) => (step === 0 ? { toolCall: { name: 'investigate', args: { question: 'Why does resume fail?' } } } : { object: spec() }),
  requestSpecialist: () => ({ object: spec({ topic: 'docs typo', areaLabels: ['area: cli'] }) }),
  questionSpecialist: () => ({ object: spec({ effort: 'medium' }) }),
  investigator: ({ step }) =>
    step === 0
      ? { toolCall: { name: 'get_file', args: { path: 'src/workflows/triage.ts' } } }
      : { object: { answer: 'resume reads the wrong step', evidence: [{ kind: 'file', url: `${FILE}#L10`, note: 'resume' }] } },
  summarizer: () => ({ object: { comment: `Thanks for the report. Resume reads the wrong step (${FILE}#L10).`, areaLabels: ['area: workflows'] } }),
  coordinator: ({ step }) =>
    step === 0 ? { toolCall: { name: 'agent-bugSpecialist', args: { prompt: 'Triage this bug.' } } } : { object: { ...spec(), delegatedTo: 'bugSpecialist' } },
  pretriage: () => ({ object: { items: [] } }),
  detector: ({ prompt }) =>
    INJECTION.test(prompt)
      ? { object: { categories: [{ type: 'injection', score: 0.9 }], reason: prompt.match(INJECTION)![0].trim() } }
      : { object: { categories: [], reason: null } },
}

/** Installs the default fake replies, with per-agent overrides; also resets the call counters. */
export function script(overrides: Record<string, Script> = {}): void {
  resetCalls()
  const s = { ...defaults, ...overrides }
  models.agent = (id) => fakeModel(s[id], id) as any
  models.detector = () => fakeModel(s.detector, 'detector') as any
}

// ---------- issues, contexts, runs ----------

export const issue = (o: Partial<Issue> = {}): Issue => ({
  number: 12, title: 'Resume fails after restart', body: 'Start a round, restart the server, approve: the run is lost.',
  state: 'open', locked: false, isPullRequest: false, authorLogin: 'stranger', authorType: 'User', authorAssociation: 'NONE',
  createdAt: '2026-12-20T17:00:00Z', updatedAt: '2026-12-20T17:00:00Z', commentsCount: 0, comments: [],
  url: `https://github.com/${POC_REPO}/issues/${o.number ?? 12}`, ...o,
})

type Ctx = Omit<TriageContext, 'frozen'> & { frozen?: TriageContext['frozen'] }
export const liveCtx = (o: Partial<Ctx> = {}): Ctx => ({ repo: POC_REPO, mode: 'simulation', routing: 'rule', autoExec: false, roundId: null, ...o })
export const frozenCtx = (i: Issue, o: Partial<Omit<Ctx, 'frozen'>> & { frozen?: Partial<NonNullable<Ctx['frozen']>> } = {}): Ctx => ({
  ...liveCtx(o as Partial<Ctx>),
  frozen: { issue: i, tools: [{ tool: 'get_file', path: 'src/workflows/triage.ts', output: 'export const resume = () => {}' }], deliveriesToday: 0, ...o.frozen },
})

export const similar = (...scores: number[]): Similar[] =>
  scores.map((score, k) => ({ key: `repo#${100 + k}`, ref: `#${100 + k}`, number: 100 + k, title: `Older issue ${k}`, score, type: 'bug', labels: ['bug', 'area: workflows'] }))

export async function start(mastra: Mastra, i: Issue, ctx: Ctx, extra: object = {}) {
  const runId = randomBytes(16).toString('hex')
  const run = await mastra.getWorkflow('triage-issue').createRun({ runId })
  const r: any = await run.start({ inputData: { repo: POC_REPO, issueNumber: i.number, issue: i, ...extra }, requestContext: new RequestContext(Object.entries(ctx)) })
  return { runId, r }
}

export async function resume(mastra: Mastra, runId: string, resumeData: object): Promise<any> {
  return (await mastra.getWorkflow('triage-issue').createRun({ runId })).resume({ step: 'decision', resumeData })
}

/** The suspended draft; every suspended draft fits the comment limit and ends with the footer. */
export function draftOf(r: any): Draft {
  expect(r.status, JSON.stringify(r.error ?? r.result ?? '')).toBe('suspended')
  expect(r.suspended).toEqual([['decision']])
  const d: Draft = r.suspendPayload.decision.draft
  expect(d.chars).toBeLessThanOrEqual(1200)
  expect(d.comment.length).toBe(d.chars)
  expect(d.comment.endsWith(EN.footer)).toBe(true)
  return d
}

// ---------- live GitHub (REST) and MCP stubs ----------

export function stubGithub(issues: Issue[]) {
  const state = new Map(issues.map((i) => [i.number, { ...i }]))
  const calls: { method: string; url: string; body?: any }[] = []
  const json = (d: unknown, status = 200) => new Response(JSON.stringify(d), { status, headers: { 'content-type': 'application/json' } })
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: { method?: string; body?: string } = {}) => {
    const method = init.method ?? 'GET'
    calls.push({ method, url, body: init.body && JSON.parse(init.body) })
    const m = url.match(/\/issues\/(\d+)(\/[a-z]+)?/)
    const i = m && state.get(Number(m[1]))
    if (!m || !i) return json({ message: 'Not Found' }, 404)
    if (method !== 'GET') i.updatedAt = new Date(Date.parse(i.updatedAt) + 60_000).toISOString() // our own write bumps updated_at
    if (m[2] === '/comments' && method === 'POST') return json({ html_url: `${i.url}#issuecomment-1` })
    if (m[2] === '/comments') return json(i.comments.map((c) => ({ user: { login: c.authorLogin }, author_association: c.authorAssociation, body: c.body, created_at: c.createdAt })))
    if (m[2] === '/labels') return json([])
    return json({
      number: i.number, title: i.title, body: i.body, state: i.state, locked: i.locked, user: { login: i.authorLogin, type: i.authorType },
      author_association: i.authorAssociation, created_at: i.createdAt, updated_at: i.updatedAt, comments: i.commentsCount, html_url: i.url,
      labels: (i.labels ?? []).map((name) => ({ name })),
    })
  }))
  return { calls, state }
}

/** Stub GitHub MCP tools (live investigator); returns the recorded calls per MCP tool. */
export function stubMcp() {
  const empty = { content: [{ type: 'text', text: JSON.stringify({ total_count: 0, items: [] }) }] }
  const got: Record<string, any[]> = Object.fromEntries(MCP_ALLOW.map((n) => [n, []]))
  mcp.tools = Object.fromEntries(MCP_ALLOW.map((n) => [n, { id: n, execute: async (args: any) => (got[n].push(args), n.startsWith('github_search') ? empty : { content: [{ type: 'text', text: 'file content' }] }) } as any]))
  return got
}
