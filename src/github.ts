import { AREA_LABELS, config, MSG, POC_REPO, TYPES } from './config'
import type { Frozen, Issue } from './schemas'

export type Github = {
  listIssuesSince(since: Date | null): Promise<Issue[]>
  getIssue(n: number): Promise<Issue>
  publish(p: { repo: string; number: number; labels: string[]; comment: string }): Promise<{ url: string; updatedAt: string }>
}

export class RepoNeverWritten extends Error {
  constructor() {
    super(MSG.neverWritten)
  }
}
export class NoWriteToken extends Error {
  constructor() {
    super('sem credencial de escrita (GITHUB_WRITE_TOKEN)')
  }
}

const API = `https://api.github.com/repos/${POC_REPO}`
const MAX_PAGES = 5 // ponytail: 5 pages × 100 issues; follow every page if the repository grows past 500 updated issues

async function call(url: string, token: string | undefined, init: { method?: string; body?: unknown } = {}) {
  const res = await fetch(url, {
    method: init.method ?? 'GET',
    headers: {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(token && { Authorization: `Bearer ${token}` }),
      ...(init.body !== undefined && { 'Content-Type': 'application/json' }),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  })
  if (!res.ok) throw new Error(`GitHub ${init.method ?? 'GET'} ${url}: ${res.status} ${await res.text()}`)
  return { data: (await res.json()) as any, next: res.headers.get('link')?.match(/<([^>]+)>;\s*rel="next"/)?.[1] }
}

const read = (url: string) => call(url, config.githubReadToken)
const WHITELIST: readonly string[] = [...TYPES, ...AREA_LABELS]

function checkNumber(n: unknown): asserts n is number {
  if (!Number.isSafeInteger(n) || (n as number) < 1) throw new Error(`número de issue inválido: ${String(n)}`)
}

const toIssue = (g: any, comments: Issue['comments'] = []): Issue => ({
  number: g.number,
  title: g.title,
  body: g.body ?? '',
  state: g.state,
  locked: g.locked,
  isPullRequest: 'pull_request' in g,
  authorLogin: g.user?.login ?? '',
  authorType: g.user?.type ?? 'User',
  authorAssociation: g.author_association,
  createdAt: g.created_at,
  updatedAt: g.updated_at,
  commentsCount: g.comments,
  comments,
  url: g.html_url,
  labels: (g.labels ?? []).map((l: any) => (typeof l === 'string' ? l : l.name)),
})

export const github: Github = {
  async listIssuesSince(since) {
    const q = new URLSearchParams({ state: 'all', sort: 'updated', direction: 'asc', per_page: '100' })
    if (since) q.set('since', since.toISOString())
    const out: Issue[] = []
    let url: string | undefined = `${API}/issues?${q}`
    for (let page = 0; url && page < MAX_PAGES; page++) {
      const r = await read(url)
      out.push(...r.data.map((g: any) => toIssue(g)))
      url = r.next
    }
    return out
  },

  async getIssue(n) {
    checkNumber(n)
    const issue = await read(`${API}/issues/${n}`)
    const comments = await read(`${API}/issues/${n}/comments?per_page=100`)
    return toIssue(
      issue.data,
      comments.data.map((c: any) => ({ authorLogin: c.user?.login ?? '', authorAssociation: c.author_association, body: c.body ?? '', createdAt: c.created_at })),
    )
  },

  async publish(p) {
    if (p.repo !== POC_REPO) throw new RepoNeverWritten()
    const token = config.githubWriteToken
    if (!token) throw new NoWriteToken()
    checkNumber(p.number)
    // Drop whitelisted labels the draft no longer has (a re-triage never leaves 2 type labels); human labels stay.
    const current: string[] = ((await read(`${API}/issues/${p.number}`)).data.labels ?? []).map((l: any) => (typeof l === 'string' ? l : l.name))
    for (const l of current.filter((l) => WHITELIST.includes(l) && !p.labels.includes(l)))
      await call(`${API}/issues/${p.number}/labels/${encodeURIComponent(l)}`, token, { method: 'DELETE' })
    await call(`${API}/issues/${p.number}/labels`, token, { method: 'POST', body: { labels: p.labels } })
    const comment = await call(`${API}/issues/${p.number}/comments`, token, { method: 'POST', body: { body: p.comment } })
    // Our own write bumps updated_at; the caller records this version as triaged.
    // The single deliberate exception to "reads use the read token": an uncached read of the post-write updated_at.
    const refreshed = await call(`${API}/issues/${p.number}`, token)
    return { url: comment.data.html_url, updatedAt: refreshed.data.updated_at }
  },
}

export function frozenGithub(f: Frozen): Github & { writes: number } {
  return {
    writes: 0,
    async listIssuesSince() {
      return [f.issue]
    },
    async getIssue() {
      return f.issueAtApproval ?? f.issue
    },
    async publish(p) {
      if (p.repo !== POC_REPO) throw new RepoNeverWritten()
      this.writes++
      return { url: `fake://published/${p.number}`, updatedAt: f.issue.updatedAt }
    },
  }
}
