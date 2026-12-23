import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { config, MSG, POC_REPO } from '../src/config'
import { frozenGithub, github, NoWriteToken } from '../src/github'
import type { Frozen, Issue } from '../src/schemas'

const API = `https://api.github.com/repos/${POC_REPO}`
const ghIssue = (n: number, extra: object = {}) => ({
  number: n, title: `t${n}`, body: null, state: 'open', locked: false,
  user: { login: 'ana', type: 'User' }, author_association: 'OWNER',
  created_at: '2026-12-20T17:00:00Z', updated_at: '2026-12-22T10:20:00Z', comments: 2,
  html_url: `https://github.com/${POC_REPO}/issues/${n}`, ...extra,
})
const json = (body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', ...headers } })

let fetchMock: ReturnType<typeof vi.fn>
const saved = { ...config }
beforeEach(() => {
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  vi.unstubAllGlobals()
  Object.assign(config, saved)
})
const auth = (i: number) => new Headers(fetchMock.mock.calls[i][1]?.headers).get('authorization')

it('refuses any other repository before touching the network', async () => {
  config.githubWriteToken = 'w'
  await expect(github.publish({ repo: 'mastra-ai/mastra', number: 1, labels: ['bug'], comment: 'x' })).rejects.toThrow(MSG.neverWritten)
  expect(fetchMock).not.toHaveBeenCalled()
})

it('refuses without a write token', async () => {
  config.githubWriteToken = undefined
  await expect(github.publish({ repo: POC_REPO, number: 1, labels: ['bug'], comment: 'x' })).rejects.toBeInstanceOf(NoWriteToken)
  expect(fetchMock).not.toHaveBeenCalled()
})

it('removes stale whitelisted labels, adds labels, comments, and returns the refreshed updatedAt', async () => {
  config.githubWriteToken = 'w'
  config.githubReadToken = 'r'
  const current = [{ name: 'question' }, { name: 'area: cli' }, { name: 'help wanted' }, { name: 'bug' }]
  fetchMock
    .mockResolvedValueOnce(json(ghIssue(1, { labels: current })))
    .mockResolvedValueOnce(json([]))
    .mockResolvedValueOnce(json([]))
    .mockResolvedValueOnce(json([{ name: 'bug' }]))
    .mockResolvedValueOnce(json({ html_url: 'https://github.com/x#c1' }))
    .mockResolvedValueOnce(json(ghIssue(1, { updated_at: '2026-12-22T11:00:00Z' })))
  const r = await github.publish({ repo: POC_REPO, number: 1, labels: ['bug', 'area: memory'], comment: 'hello' })
  expect(r).toEqual({ url: 'https://github.com/x#c1', updatedAt: '2026-12-22T11:00:00Z' })
  const calls = fetchMock.mock.calls.map(([u, i]) => [i?.method ?? 'GET', u, i?.body && JSON.parse(i.body)])
  expect(calls).toEqual([
    ['GET', `${API}/issues/1`, undefined],
    ['DELETE', `${API}/issues/1/labels/question`, undefined],
    ['DELETE', `${API}/issues/1/labels/area%3A%20cli`, undefined],
    ['POST', `${API}/issues/1/labels`, { labels: ['bug', 'area: memory'] }],
    ['POST', `${API}/issues/1/comments`, { body: 'hello' }],
    ['GET', `${API}/issues/1`, undefined],
  ])
  for (const u of calls.map((c) => c[1] as string)) expect(u.startsWith(`${API}/`)).toBe(true)
  expect(auth(0)).toBe('Bearer r')
  for (const i of [1, 2, 3, 4, 5]) expect(auth(i)).toBe('Bearer w')
})

it('refuses a non-integer issue number before building any URL', async () => {
  config.githubWriteToken = 'w'
  for (const n of ['1/../../x', 0, -1, 1.5, Number.NaN] as never[]) {
    await expect(github.publish({ repo: POC_REPO, number: n, labels: ['bug'], comment: 'x' })).rejects.toThrow('número de issue inválido')
    await expect(github.getIssue(n)).rejects.toThrow('número de issue inválido')
  }
  expect(fetchMock).not.toHaveBeenCalled()
})

it('lists since a date, follows pagination and maps fields; reads never send the write token', async () => {
  config.githubWriteToken = 'w'
  config.githubReadToken = undefined
  const T = new Date('2026-12-22T10:00:00Z')
  fetchMock
    .mockResolvedValueOnce(json([ghIssue(1), ghIssue(2, { pull_request: {} })], { link: `<${API}/issues?page=2>; rel="next", <${API}/issues?page=2>; rel="last"` }))
    .mockResolvedValueOnce(json([ghIssue(3, { user: { login: 'dependabot[bot]', type: 'Bot' } })]))
  const list = await github.listIssuesSince(T)
  const url = new URL(fetchMock.mock.calls[0][0])
  expect(Object.fromEntries(url.searchParams)).toEqual({ state: 'all', sort: 'updated', direction: 'asc', per_page: '100', since: T.toISOString() })
  expect(fetchMock.mock.calls[1][0]).toBe(`${API}/issues?page=2`)
  expect(list.map((i) => i.number)).toEqual([1, 2, 3])
  expect(list[0]).toMatchObject({ isPullRequest: false, body: '', commentsCount: 2, authorType: 'User', authorAssociation: 'OWNER' })
  expect(list[1].isPullRequest).toBe(true)
  expect(list[2].authorType).toBe('Bot')
  expect(auth(0)).toBeNull()

  config.githubReadToken = 'r'
  fetchMock
    .mockResolvedValueOnce(json(ghIssue(1)))
    .mockResolvedValueOnce(json([{ user: { login: 'bo' }, author_association: 'NONE', body: 'hi', created_at: '2026-12-21T00:00:00Z' }]))
  const one = await github.getIssue(1)
  expect(one.comments).toEqual([{ authorLogin: 'bo', authorAssociation: 'NONE', body: 'hi', createdAt: '2026-12-21T00:00:00Z' }])
  expect(fetchMock.mock.calls[3][0]).toBe(`${API}/issues/1/comments?per_page=100`)
  expect([auth(2), auth(3)]).toEqual(['Bearer r', 'Bearer r'])
})

it('frozen twin serves the snapshot and counts writes', async () => {
  const issue = { number: 7, updatedAt: '2026-12-22T10:20:00Z' } as Issue
  const frozen: Frozen = { issue, tools: [], deliveriesToday: 0 }
  const f = frozenGithub(frozen)
  expect(await f.getIssue(7)).toBe(issue)
  expect(await f.listIssuesSince(null)).toEqual([issue])
  expect(await f.publish({ repo: POC_REPO, number: 7, labels: [], comment: '' })).toEqual({ url: 'fake://published/7', updatedAt: issue.updatedAt })
  expect(f.writes).toBe(1)
  const later = { ...issue, commentsCount: 1 }
  expect(await frozenGithub({ ...frozen, issueAtApproval: later }).getIssue(7)).toBe(later)
  expect(fetchMock).not.toHaveBeenCalled()
})
