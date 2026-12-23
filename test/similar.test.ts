import { PGlite } from '@electric-sql/pglite'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'

// PgVector warms its cache on construction; keep the test offline.
const pgv = vi.hoisted(() => ({ query: vi.fn(), upsert: vi.fn(), deleteIndex: vi.fn(), createIndex: vi.fn() }))
vi.mock('@mastra/pg', () => ({ PgVector: class { query = pgv.query; upsert = pgv.upsert; deleteIndex = pgv.deleteIndex; createIndex = pgv.createIndex } }))

import { config, MSG } from '../src/config'
import { db, getMeta, migrate, setMeta } from '../src/db'
import { github } from '../src/github'
import { models } from '../src/models'
import type { Issue } from '../src/schemas'
import { embed, embeddingText, findSimilar, IndexModelMismatch, indexIssue, pickDuplicates, reindex, truncateForEmbedding } from '../src/similar'

const pg = new PGlite()
const saved = config.embeddingModel
const realEmbedder = models.embedder
beforeAll(() => {
  db.sql = (t, p) => pg.query(t, p)
})
beforeEach(async () => {
  await pg.exec('DROP SCHEMA public CASCADE; CREATE SCHEMA public')
  await migrate()
  for (const f of Object.values(pgv)) f.mockReset()
})
afterEach(() => {
  config.embeddingModel = saved
  models.embedder = realEmbedder
  vi.restoreAllMocks()
})

const fakeEmbedder = (doEmbed: (a: { values: string[] }) => Promise<{ embeddings: number[][] }>) => {
  const spy = vi.fn(doEmbed)
  models.embedder = (() => ({ doEmbed: spy })) as never
  return spy
}
const ok = async () => ({ embeddings: [[0.1, 0.2]] })

it('keeps scores ≥ 0.70, at most 3', () => {
  expect(pickDuplicates([{ score: 0.91 }, { score: 0.84 }, { score: 0.72 }, { score: 0.69 }])).toEqual([{ score: 0.91 }, { score: 0.84 }, { score: 0.72 }])
  expect(pickDuplicates([{ score: 0.99 }, { score: 0.98 }, { score: 0.97 }, { score: 0.96 }])).toHaveLength(3)
})

it('a stack trace after ~3k tokens survives truncation; no lone surrogate at the cut', () => {
  const long = 'a'.repeat(12_000) + 'STACK_TRACE_MARKER'
  expect(truncateForEmbedding(long)).toContain('STACK_TRACE_MARKER')
  expect(truncateForEmbedding('b'.repeat(30_000))).toHaveLength(24_000)
  const cut = truncateForEmbedding('c'.repeat(23_999) + '😀')
  expect(cut).toHaveLength(23_999)
  expect(embeddingText({ title: 'T', body: 'B' })).toBe('T\n\nB')
})

it('refuses to search an index built with another embedding model', async () => {
  await setMeta('embedding_model', 'openai/text-embedding-3-small')
  config.embeddingModel = 'openai/text-embedding-3-large'
  const spy = fakeEmbedder(ok)
  const p = findSimilar({ title: 'x', body: '', createdBefore: new Date().toISOString(), excludeKey: 'k' })
  await expect(p).rejects.toThrow(MSG.reindex)
  await expect(p).rejects.toBeInstanceOf(IndexModelMismatch)
  expect(spy).not.toHaveBeenCalled()
})

it('halves the text on a 400 (token limit) and keeps the beginning', async () => {
  const spy = fakeEmbedder(async ({ values }) => {
    if (values[0].length > 10_000) throw Object.assign(new Error('maximum context length'), { statusCode: 400 })
    return { embeddings: [[values[0].includes('EARLY_MARKER') ? 1 : 0]] }
  })
  expect(await embed('x'.repeat(5_000) + 'EARLY_MARKER' + 'y'.repeat(40_000))).toEqual([1])
  expect(spy.mock.calls.map(([a]) => a.values[0].length)).toEqual([24_000, 12_000, 6_000])
})

it('does not retry other errors, nor below ~3,000 chars', async () => {
  fakeEmbedder(async () => { throw Object.assign(new Error('boom'), { statusCode: 500 }) })
  await expect(embed('x'.repeat(20_000))).rejects.toThrow('boom')
  const spy = fakeEmbedder(async () => { throw Object.assign(new Error('too long'), { statusCode: 400 }) })
  await expect(embed('x'.repeat(20_000))).rejects.toThrow('too long')
  expect(spy.mock.calls.at(-1)![0].values[0].length).toBe(3_000)
})

it('indexes whitelisted labels only, with the type first', async () => {
  fakeEmbedder(ok)
  await indexIssue({ key: 'dataset/a', number: null, title: 't', body: 'b', type: 'bug', labels: ['question', 'area: cli', 'security'], createdAt: '2026-12-01T00:00:00Z', source: 'dataset' })
  expect(pgv.upsert.mock.calls[0][0].metadata[0].labels).toEqual(['bug', 'area: cli'])
})

it('a reindex that fails midway leaves the index unusable until it completes', async () => {
  await setMeta('embedding_model', config.embeddingModel)
  const issue = (n: number, title: string): Issue => ({
    number: n, title, body: '', state: 'open', locked: false, isPullRequest: false, authorLogin: 'a', authorType: 'User',
    authorAssociation: 'OWNER', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', commentsCount: 0, comments: [],
    url: '', labels: ['bug'],
  })
  const list = vi.spyOn(github, 'listIssuesSince').mockResolvedValue([issue(1, 'first'), issue(2, 'second')])
  let n = 0
  fakeEmbedder(async () => { if (++n === 2) throw new Error('embedder down'); return { embeddings: [[0.1]] } })
  await expect(reindex([])).rejects.toThrow('embedder down')
  expect(list.mock.invocationCallOrder[0]).toBeLessThan(pgv.deleteIndex.mock.invocationCallOrder[0])
  await expect(findSimilar({ title: 'x', body: '', createdBefore: new Date().toISOString(), excludeKey: 'k' })).rejects.toThrow(MSG.reindex)

  n = 10
  expect(await reindex([])).toEqual({ indexed: 2 })
  expect(await getMeta('embedding_model')).toBe(config.embeddingModel)
})
