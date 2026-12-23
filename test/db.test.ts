import { PGlite } from '@electric-sql/pglite'
import { beforeAll, beforeEach, expect, it } from 'vitest'
import { POC_REPO } from '../src/config'
import {
  claimPublish, db, deliveriesToday, finishDraft, finishRound, getDraft, getMeta, latestDraft, lastRound, lastTriagedVersion,
  markTriaged, migrate, recordDelivery, saveDraft, setMeta, startRound,
} from '../src/db'
import type { Draft } from '../src/schemas'

const pg = new PGlite()
beforeAll(() => {
  db.sql = (t, p) => pg.query(t, p)
})
beforeEach(async () => {
  await pg.exec('DROP SCHEMA public CASCADE; CREATE SCHEMA public')
  await migrate()
})

const now = new Date('2026-12-22T13:00:00Z')
const T1 = new Date('2026-12-22T12:55:00Z')
const minutes = (d: Date, m: number) => new Date(d.getTime() + m * 60_000)
const status = async (id: string) => (await pg.query<{ status: string }>('SELECT status FROM rounds WHERE id = $1', [id])).rows[0]?.status

const row = (triageId: string) => ({
  triageId, issueNumber: 12, mode: 'simulation' as const,
  createdAt: '2026-12-20T17:05:00Z', expiresAt: '2026-12-27T17:05:00Z',
  draft: { runId: triageId, repo: POC_REPO } as Draft,
})

it('never overlaps a running round and records the skip', async () => {
  expect(await startRound('r1', now)).toEqual({ ok: true, since: null })
  expect(await startRound('r2', now)).toEqual({ ok: false })
  expect(await status('r2')).toBe('skipped')
  expect(await lastRound()).toMatchObject({ id: 'r1', status: 'running' })
})

it('marks a running round older than 30 minutes as failed and runs the new one', async () => {
  await startRound('r1', now)
  expect((await startRound('r3', minutes(now, 31))).ok).toBe(true)
  expect(await status('r1')).toBe('failed')
})

it('a failed round never moves the watermark', async () => {
  await startRound('r1', now)
  await finishRound('r1', { status: 'completed', watermark: T1, report: { n: 1 } })
  await startRound('r4', minutes(now, 60))
  await finishRound('r4', { status: 'failed' })
  expect(await startRound('r5', minutes(now, 120))).toEqual({ ok: true, since: T1 })
})

it('keeps the latest triaged version', async () => {
  expect(await lastTriagedVersion(100)).toBeNull()
  await markTriaged(100, '2026-12-22T10:00:00Z')
  await markTriaged(100, '2026-12-22T11:00:00Z')
  expect(await lastTriagedVersion(100)).toBe('2026-12-22T11:00:00Z')
  await markTriaged(100, '2026-12-22T10:30:00Z') // never goes backwards
  expect(await lastTriagedVersion(100)).toBe('2026-12-22T11:00:00Z')
})

it('claims a publish once', async () => {
  await saveDraft(row('t1'))
  expect(await claimPublish('t1')).toEqual({ claimed: true })
  await finishDraft('t1', 'published', { url: 'u' })
  expect(await claimPublish('t1')).toEqual({ claimed: false, status: 'published', url: 'u' })
  expect((await latestDraft(12))?.triageId).toBe('t1')
})

it('two concurrent claims → exactly one wins', async () => {
  await saveDraft(row('t2'))
  const r = await Promise.all([claimPublish('t2'), claimPublish('t2')])
  expect(r.filter((x) => x.claimed)).toHaveLength(1)
})

it('saveDraft upserts and keeps pending; reject keeps the reason in history', async () => {
  await saveDraft(row('t3'))
  await saveDraft({ ...row('t3'), draft: { ...row('t3').draft, comment: 'edited' } as Draft })
  const d = await getDraft('t3')
  expect(d).toMatchObject({ status: 'pending', draft: { comment: 'edited' } })
  await finishDraft('t3', 'rejected', { reason: 'off-topic' })
  expect((await getDraft('t3'))?.history.at(-1)).toMatchObject({ status: 'rejected', reason: 'off-topic' })
})

it('meta round-trips', async () => {
  expect(await getMeta('k')).toBeNull()
  await setMeta('k', 'a')
  await setMeta('k', 'b')
  expect(await getMeta('k')).toBe('b')
})

it('claims delivery slots atomically up to the daily cap and keeps the package', async () => {
  const d = (triageId: string, day = '2026-12-22') => ({ triageId, day, issueNumber: 1, pkg: { id: triageId } as never })
  expect(await Promise.all([recordDelivery(d('d1'), 3), recordDelivery(d('d2'), 3), recordDelivery(d('d3'), 3), recordDelivery(d('d4'), 3)]))
    .toEqual(expect.arrayContaining([true, true, true, false]))
  expect(await recordDelivery(d('d5'), 3)).toBe(false)
  expect(await recordDelivery(d('d6', '2026-12-21'), 3)).toBe(true)
  expect(await deliveriesToday('2026-12-22')).toBe(3)
  const pkgs = await pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM deliveries WHERE day = '2026-12-22'`)
  expect(pkgs.rows[0].n).toBe(3)
})

it('saveDraft never reopens a decided or publishing draft', async () => {
  await saveDraft(row('t4'))
  await finishDraft('t4', 'rejected', { reason: 'no' })
  await saveDraft({ ...row('t4'), draft: { ...row('t4').draft, comment: 'late edit' } as Draft })
  expect(await getDraft('t4')).toMatchObject({ status: 'rejected', draft: { runId: 't4' } })
  expect((await getDraft('t4'))?.draft.comment).toBeUndefined()
  await saveDraft(row('t5'))
  await claimPublish('t5')
  await saveDraft(row('t5'))
  expect((await getDraft('t5'))?.status).toBe('publishing')
})
