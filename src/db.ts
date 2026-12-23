import pg from 'pg'
import { config } from './config'
import type { Draft, ExecutionPackage } from './schemas'

type Sql = (text: string, params?: unknown[]) => Promise<{ rows: any[] }>

let pool: pg.Pool | undefined
let ready: Promise<void> | undefined
// Mutable: tests assign a PGlite query function.
// The real pool creates the tables on first use, so `mastra dev` (Studio, schedule) works before any CLI command.
export const db: { sql: Sql } = {
  sql: async (text, params) => {
    const p = (pool ??= new pg.Pool({ connectionString: config.databaseUrl }))
    ready ??= (async () => { for (const s of MIGRATIONS) await p.query(s) })().catch((e) => { ready = undefined; throw e })
    await ready
    return p.query(text, params)
  },
}
export async function closeDb(): Promise<void> {
  await pool?.end()
  pool = undefined
  ready = undefined
}

export type DraftStatus = 'pending' | 'publishing' | 'published' | 'simulated' | 'rejected' | 'refused' | 'delivered'
export type DraftRow = {
  triageId: string
  issueNumber: number
  status: DraftStatus
  mode: 'simulation' | 'publish'
  createdAt: string
  expiresAt: string
  draft: Draft
  publishedUrl: string | null
  history: { at: string; status: string; reason: string | null }[]
}

const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS rounds (id text PRIMARY KEY, status text NOT NULL, started_at timestamptz NOT NULL,
    finished_at timestamptz, watermark timestamptz, report jsonb)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS one_running_round ON rounds ((status)) WHERE status = 'running'`,
  `CREATE TABLE IF NOT EXISTS triaged (issue_number int PRIMARY KEY, version text NOT NULL, triaged_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS drafts (triage_id text PRIMARY KEY, issue_number int NOT NULL, status text NOT NULL, mode text NOT NULL,
    created_at timestamptz NOT NULL, expires_at timestamptz NOT NULL, draft jsonb NOT NULL, published_url text,
    history jsonb NOT NULL DEFAULT '[]')`,
  `CREATE TABLE IF NOT EXISTS deliveries (triage_id text PRIMARY KEY, day text NOT NULL, issue_number int NOT NULL,
    package jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS delivery_days (day text PRIMARY KEY, n int NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS meta (key text PRIMARY KEY, value text NOT NULL)`,
  // Why a version left the flow without a draft (junk, blocked, gave up); null for a drafted version.
  `ALTER TABLE triaged ADD COLUMN IF NOT EXISTS skip jsonb`,
  `CREATE TABLE IF NOT EXISTS failures (issue_number int NOT NULL, version text NOT NULL, attempts int NOT NULL,
    PRIMARY KEY (issue_number, version))`,
]

export async function migrate(): Promise<void> {
  for (const stmt of MIGRATIONS) await db.sql(stmt)
}

export async function startRound(id: string, now: Date): Promise<{ ok: true; since: Date | null } | { ok: false }> {
  // A server killed mid-round leaves 'running' behind; after staleRoundMinutes it no longer blocks.
  await db.sql(
    `UPDATE rounds SET status = 'failed', finished_at = $1 WHERE status = 'running' AND started_at < $1::timestamptz - make_interval(mins => $2)`,
    [now, config.staleRoundMinutes],
  )
  const ins = await db.sql(
    `INSERT INTO rounds (id, status, started_at) VALUES ($1, 'running', $2) ON CONFLICT DO NOTHING RETURNING id`,
    [id, now],
  )
  if (!ins.rows.length) {
    await db.sql(`INSERT INTO rounds (id, status, started_at, finished_at) VALUES ($1, 'skipped', $2, $2) ON CONFLICT DO NOTHING`, [id, now])
    return { ok: false }
  }
  const w = await db.sql(
    `SELECT watermark FROM rounds WHERE status = 'completed' AND watermark IS NOT NULL ORDER BY started_at DESC LIMIT 1`,
  )
  return { ok: true, since: w.rows[0]?.watermark ? new Date(w.rows[0].watermark) : null }
}

export async function finishRound(id: string, r: { status: 'completed' | 'failed'; watermark?: Date; report?: unknown }): Promise<void> {
  await db.sql(`UPDATE rounds SET status = $2, finished_at = now(), watermark = $3, report = $4 WHERE id = $1`, [
    id, r.status, r.watermark ?? null, r.report === undefined ? null : JSON.stringify(r.report),
  ])
}

/** The round `id`, or the latest one; `withReport` skips the rows that have none (skipped, failed, running). */
export async function lastRound(id?: string, withReport = false): Promise<{ id: string; status: string; report: unknown } | null> {
  const r = await db.sql(
    `SELECT id, status, report FROM rounds ${id ? 'WHERE id = $1' : withReport ? 'WHERE report IS NOT NULL' : ''}
     ORDER BY started_at DESC, finished_at DESC NULLS FIRST LIMIT 1`,
    id ? [id] : [],
  )
  return r.rows[0] ?? null
}

export async function lastTriagedVersion(n: number): Promise<string | null> {
  return (await db.sql(`SELECT version FROM triaged WHERE issue_number = $1`, [n])).rows[0]?.version ?? null
}

export type SkipNote = { reason: string; detail?: string }

/** `version` is the issue's updated_at (ISO); it never moves backwards. `skip`: why it left without a draft. */
export async function markTriaged(n: number, version: string, skip?: SkipNote): Promise<void> {
  await db.sql(
    `INSERT INTO triaged (issue_number, version, triaged_at, skip) VALUES ($1, $2, now(), $3)
     ON CONFLICT (issue_number) DO UPDATE SET version = EXCLUDED.version, triaged_at = now(), skip = EXCLUDED.skip
     WHERE triaged.version::timestamptz < EXCLUDED.version::timestamptz`,
    [n, version, skip ? JSON.stringify(skip) : null],
  )
}

/** The stored skip of the last triaged version, if it left without a draft. */
export async function lastSkip(n: number): Promise<SkipNote | null> {
  return (await db.sql(`SELECT skip FROM triaged WHERE issue_number = $1`, [n])).rows[0]?.skip ?? null
}

/** One more failed attempt at this version; returns the attempts so far. */
export async function recordFailure(n: number, version: string): Promise<number> {
  const r = await db.sql(
    `INSERT INTO failures (issue_number, version, attempts) VALUES ($1, $2, 1)
     ON CONFLICT (issue_number, version) DO UPDATE SET attempts = failures.attempts + 1 RETURNING attempts`,
    [n, version],
  )
  return r.rows[0].attempts
}

/** Mode and expiry are fixed by the first save; later saves replace only the draft body. */
export async function saveDraft(row: {
  triageId: string; issueNumber: number; mode: 'simulation' | 'publish'; createdAt: string; expiresAt: string; draft: Draft
}): Promise<void> {
  await db.sql(
    `INSERT INTO drafts (triage_id, issue_number, status, mode, created_at, expires_at, draft) VALUES ($1, $2, 'pending', $3, $4, $5, $6)
     ON CONFLICT (triage_id) DO UPDATE SET draft = EXCLUDED.draft WHERE drafts.status = 'pending'`,
    [row.triageId, row.issueNumber, row.mode, row.createdAt, row.expiresAt, JSON.stringify(row.draft)],
  )
}

const toRow = (r: any): DraftRow => ({
  triageId: r.triage_id,
  issueNumber: r.issue_number,
  status: r.status,
  mode: r.mode,
  createdAt: new Date(r.created_at).toISOString(),
  expiresAt: new Date(r.expires_at).toISOString(),
  draft: r.draft,
  publishedUrl: r.published_url,
  history: r.history,
})

export async function getDraft(triageId: string): Promise<DraftRow | null> {
  const r = (await db.sql(`SELECT * FROM drafts WHERE triage_id = $1`, [triageId])).rows[0]
  return r ? toRow(r) : null
}

export async function latestDraft(issueNumber: number): Promise<DraftRow | null> {
  const r = (await db.sql(`SELECT * FROM drafts WHERE issue_number = $1 ORDER BY created_at DESC LIMIT 1`, [issueNumber])).rows[0]
  return r ? toRow(r) : null
}

// ponytail: a crash between claim and publish leaves 'publishing'; the operator re-triages
export async function claimPublish(triageId: string): Promise<{ claimed: true } | { claimed: false; status: string; url: string | null }> {
  const r = await db.sql(`UPDATE drafts SET status = 'publishing' WHERE triage_id = $1 AND status = 'pending' RETURNING triage_id`, [triageId])
  if (r.rows.length) return { claimed: true }
  const d = await getDraft(triageId)
  return { claimed: false, status: d?.status ?? 'missing', url: d?.publishedUrl ?? null }
}

export async function finishDraft(
  triageId: string,
  status: 'published' | 'simulated' | 'rejected' | 'refused' | 'delivered',
  extra: { url?: string; reason?: string } = {},
): Promise<void> {
  const entry = { at: new Date().toISOString(), status, reason: extra.reason ?? null }
  await db.sql(
    `UPDATE drafts SET status = $2, published_url = COALESCE($3, published_url), history = history || $4::jsonb WHERE triage_id = $1`,
    [triageId, status, extra.url ?? null, JSON.stringify([entry])],
  )
}

/** A history entry that keeps the status (e.g. 'edited'). */
export async function noteDraft(triageId: string, status: string, reason: string | null = null): Promise<void> {
  const entry = { at: new Date().toISOString(), status, reason }
  await db.sql(`UPDATE drafts SET history = history || $2::jsonb WHERE triage_id = $1`, [triageId, JSON.stringify([entry])])
}

export async function deliveriesToday(day: string): Promise<number> {
  return (await db.sql(`SELECT n FROM delivery_days WHERE day = $1`, [day])).rows[0]?.n ?? 0
}

/** Claims one of the day's `perDay` slots and records the package in one statement; false = cap reached. */
export async function recordDelivery(
  row: { triageId: string; day: string; issueNumber: number; pkg: ExecutionPackage },
  perDay: number = config.deliveriesPerDay,
): Promise<boolean> {
  if (perDay < 1) return false
  const r = await db.sql(
    `WITH slot AS (
       INSERT INTO delivery_days (day, n) VALUES ($1, 1)
       ON CONFLICT (day) DO UPDATE SET n = delivery_days.n + 1 WHERE delivery_days.n < $5 RETURNING n
     )
     INSERT INTO deliveries (triage_id, day, issue_number, package) SELECT $2, $1, $3, $4 FROM slot
     ON CONFLICT DO NOTHING RETURNING triage_id`,
    [row.day, row.triageId, row.issueNumber, JSON.stringify(row.pkg), perDay],
  )
  return r.rows.length > 0
}

export async function getMeta(key: string): Promise<string | null> {
  return (await db.sql(`SELECT value FROM meta WHERE key = $1`, [key])).rows[0]?.value ?? null
}

export async function setMeta(key: string, value: string): Promise<void> {
  await db.sql(`INSERT INTO meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [key, value])
}
