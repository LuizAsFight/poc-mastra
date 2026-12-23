import { PgVector } from '@mastra/pg'
import { config, logger, MSG, TYPES } from './config'
import { getMeta, setMeta } from './db'
import { github } from './github'
import { models } from './models'
import { enforceLabels } from './policy'
import type { Duplicate, Issue, TriageType } from './schemas'

export const INDEX = 'issues'
export const DIM = 1536

export const vector = new PgVector({ id: 'issues', connectionString: config.databaseUrl })

/** Index key of a repository issue; dataset items use `dataset/<id>`. */
export const repoKey = (n: number) => `repo#${n}`

const MIN_CHARS = 3_000
// Slicing can split a surrogate pair; a lone high surrogate is dropped.
const cut = (text: string, max: number) => text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '')

// ponytail: char heuristic ≈ 6–8k tokens, under the 8191-token limit
export const truncateForEmbedding = (text: string) => cut(text, 24_000)

/** The one text shape embedded for an issue, on both the index and the query side. */
export const embeddingText = (i: { title: string; body: string }) => `${i.title}\n\n${i.body}`

export const pickDuplicates = <T extends { score: number }>(results: T[]): T[] =>
  results.filter((r) => r.score >= config.duplicateMin).slice(0, 3)

export class IndexModelMismatch extends Error {
  constructor() {
    super(MSG.reindex)
  }
}

// ponytail: on a 400 (token limit) retry at half length down to ~3,000 chars; a real tokenizer (tiktoken) would cut exactly once
export async function embed(text: string): Promise<number[]> {
  let t = truncateForEmbedding(text)
  for (;;) {
    try {
      return (await models.embedder().doEmbed({ values: [t] })).embeddings[0]
    } catch (e) {
      if ((e as { statusCode?: number }).statusCode !== 400 || t.length <= MIN_CHARS) throw e
      t = cut(t, Math.max(MIN_CHARS, Math.floor(t.length / 2)))
    }
  }
}

export type Similar = Duplicate & { key: string; type: TriageType; labels: string[] }

export async function findSimilar(q: {
  title: string; body: string; createdBefore: string; excludeKey: string; source?: 'repo' | 'dataset'
}): Promise<Similar[]> {
  if ((await getMeta('embedding_model')) !== config.embeddingModel) throw new IndexModelMismatch()
  const results = await vector.query({
    indexName: INDEX,
    queryVector: await embed(embeddingText(q)),
    topK: 4,
    filter: { createdAtMs: { $lt: Date.parse(q.createdBefore) }, ...(q.source && { source: q.source }) },
  })
  return results
    .filter((r) => r.id !== q.excludeKey)
    .map((r) => {
      const m = r.metadata as { ref: string; number: number | null; title: string; type: TriageType; labels: string[] }
      return { key: r.id, ref: m.ref, number: m.number, title: m.title, score: r.score, type: m.type, labels: m.labels }
    })
}

export async function indexIssue(e: {
  key: string; number: number | null; title: string; body: string; type: TriageType; labels: string[]; createdAt: string; source: 'repo' | 'dataset'
}): Promise<void> {
  await vector.upsert({
    indexName: INDEX,
    ids: [e.key],
    vectors: [await embed(embeddingText(e))],
    metadata: [{
      ref: e.source === 'repo' ? `#${e.number}` : e.key,
      number: e.number, title: e.title, type: e.type, labels: enforceLabels(e.type, e.labels),
      createdAtMs: Date.parse(e.createdAt), source: e.source,
    }],
  })
}

const typeOf = (labels: string[]) => labels.find((l): l is TriageType => (TYPES as readonly string[]).includes(l))

/** The subset of a dataset item (Task 11) that reindex reads. */
type IndexableItem = { id: string; issue: Issue; gold: { type: TriageType | null; labels: string[] } }

/** Indexes the dataset items that have a gold type (junk and injection items are no duplicate target); returns how many. */
export async function indexDataset(items: IndexableItem[]): Promise<number> {
  const typed = items.filter((d) => d.gold.type)
  for (const d of typed) {
    await indexIssue({ key: `dataset/${d.id}`, number: null, title: d.issue.title, body: d.issue.body, type: d.gold.type!, labels: d.gold.labels, createdAt: d.issue.createdAt, source: 'dataset' })
  }
  return typed.length
}

export async function reindex(datasetItems: IndexableItem[]): Promise<{ indexed: number }> {
  // Fetch first: a GitHub failure leaves the old index intact.
  const repo = await github.listIssuesSince(null).catch((e: Error) => {
    // The public repository may not exist yet; the dataset still gets indexed.
    if (!/: 404 /.test(e.message)) throw e
    logger.warn(`reindex: repositório não encontrado, só o dataset entra (${e.message.slice(0, 80)})`)
    return [] as Issue[]
  })
  // Until the last line, findSimilar refuses (IndexModelMismatch) instead of searching a half-built index.
  await setMeta('embedding_model', '')
  await vector.deleteIndex({ indexName: INDEX })
  await vector.createIndex({ indexName: INDEX, dimension: DIM, metric: 'cosine' })
  let indexed = 0
  // Only triaged repository issues (with a type label) are duplicate targets; junk/injection items have no type.
  for (const i of repo) {
    const type = typeOf(i.labels ?? [])
    if (i.isPullRequest || !type) continue
    await indexIssue({ key: repoKey(i.number), number: i.number, title: i.title, body: i.body, type, labels: i.labels ?? [], createdAt: i.createdAt, source: 'repo' })
    indexed++
  }
  indexed += await indexDataset(datasetItems)
  await setMeta('embedding_model', config.embeddingModel)
  return { indexed }
}
