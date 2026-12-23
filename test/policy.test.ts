import { afterEach, describe, expect, it, vi } from 'vitest'
import { EN, MSG, POC_REPO } from '../src/config'
import type { Draft, Issue } from '../src/schemas'
import {
  authorTrust, autonomy, buildPackage, costUsd, dayKey, enforceLabels, filterEvidence, finalizeComment,
  freeRule, isExpired, issueChanged, parseEditLabels, routeType, SPECIALIST_FOR,
} from '../src/policy'

const issue: Issue = {
  number: 12, title: 'Resume form drops edits', body: 'Steps…', state: 'open', locked: false, isPullRequest: false,
  authorLogin: 'ana', authorType: 'User', authorAssociation: 'OWNER',
  createdAt: '2026-12-20T17:00:00Z', updatedAt: '2026-12-22T10:20:00Z', commentsCount: 0, comments: [],
  url: `https://github.com/${POC_REPO}/issues/12`,
}

const draft: Draft = {
  runId: 'run-1', repo: POC_REPO, mode: 'simulation', routing: 'rule', kind: 'full',
  issue, trust: { team: true, source: 'GitHub: OWNER' },
  type: 'documentation', confidence: 94, uncertain: false, specialist: 'requestSpecialist',
  labels: ['documentation', 'area: cli'], duplicates: [], comment: 'c', chars: 1, evidence: [], notes: [], topic: 'readme',
  autonomy: { eligible: true, criteria: [{ id: 'author', label: 'autor do time', met: true }] },
  usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 }, durationMs: 1,
  createdAt: '2026-12-20T17:05:00Z', expiresAt: '2026-12-27T17:05:00Z',
  summary: 'Fix README', doneCriteria: ['README updated'], investigatorCalled: false,
}

const base = {
  team: true, autoExec: true, type: 'documentation' as const, confidence: 94, effort: 'low' as const, risk: 'low' as const,
  touchesSensitive: false, codeEvidence: 0, deliveriesToday: 0, perDay: 3,
}
const unmet = (r: ReturnType<typeof autonomy>) => r.criteria.filter((c) => !c.met)

describe('policy', () => {
  it('routes by confidence and picks a stable specialist', () => {
    expect(routeType({ type: 'bug', confidence: 55 })).toEqual({ route: 'question', uncertain: true })
    expect(routeType({ type: 'bug', confidence: 60 })).toEqual({ route: 'bug', uncertain: false })
    for (let i = 0; i < 10; i++) expect(SPECIALIST_FOR[routeType({ type: 'bug', confidence: 90 }).route]).toBe('bugSpecialist')
  })

  it('limits labels', () => {
    expect(enforceLabels('bug', ['area: memory', 'Storage', 'area: cli', 'area: mcp', 'security'])).toEqual(['bug', 'area: memory', 'area: cli'])
    expect(parseEditLabels(['bug', 'security'])).toEqual({ ok: false, message: expect.stringContaining('area: workflows') })
    expect(parseEditLabels([' Area: Workflows ', 'BUG'])).toEqual({ ok: true, labels: ['bug', 'area: workflows'] })
    expect(parseEditLabels(['bug', 'question']).ok).toBe(false)
  })

  it('finalizes the comment', () => {
    const c = finalizeComment('x'.repeat(2000))
    expect(c.chars).toBeLessThanOrEqual(1200)
    expect(c.text.endsWith(EN.footer)).toBe(true)
    const s = finalizeComment('This is a sentence. '.repeat(100))
    expect(s.chars).toBeLessThanOrEqual(1200)
    expect(s.text).toContain('.…')
    expect(finalizeComment('thanks @octocat').text).toContain('`@octocat`')
  })

  it('wraps mentions only outside code', () => {
    const t = finalizeComment('cc (@a), **@b**, "@c", cc,@d and @e-f. Run `npm install @mastra/core` or\n```\n@mastra/core\n```\nmail x@y.com').text
    for (const m of ['@a', '@b', '@c', '@d', '@e-f']) expect(t).toContain('`' + m + '`')
    expect(t).toContain('`npm install @mastra/core`')
    expect(t).toContain('```\n@mastra/core\n```')
    expect(t).toContain('x@y.com')
  })

  it('hard-cuts at whitespace, never inside a wrapped mention', () => {
    const body = ('word @someone ').repeat(120)
    const t = finalizeComment(body).text.slice(0, -(EN.footer.length + 2))
    expect(t.endsWith('…')).toBe(true)
    expect((t.match(/`/g) ?? []).length % 2).toBe(0)
  })

  it('defangs links outside the repository, outside code', () => {
    const ok = `https://github.com/${POC_REPO}/blob/main/src/a.ts#L3`
    const t = finalizeComment(
      `See ${ok} and [the file](${ok}). Not https://evil.example/x, [docs](https://evil.example/d), www.evil.example/y, ` +
        `[rel](/x), <https://evil.example/auto>, https://github.com/${POC_REPO}-fork/a, and \`curl https://code.example\`\n` +
        '```\nhttps://fenced.example\n```',
    ).text
    expect(t).toContain(`See ${ok} and [the file](${ok}).`)
    expect(t).toContain('Not `https://evil.example/x`,')
    expect(t).toContain('docs (`https://evil.example/d`)')
    expect(t).not.toContain('](https://evil')
    expect(t).toContain('`www.evil.example/y`')
    expect(t).toContain('rel (`/x`)')
    expect(t).toContain('<`https://evil.example/auto`>')
    expect(t).toContain(`\`https://github.com/${POC_REPO}-fork/a\``)
    expect(t).toContain('`curl https://code.example`')
    expect(t).toContain('```\nhttps://fenced.example\n```')
  })

  it('is idempotent', () => {
    for (const x of ['thanks @octocat', 'Not https://evil.example/x or [d](https://evil.example/d)', 'This is a sentence. '.repeat(100), 'x'.repeat(2000)]) {
      const once = finalizeComment(x).text
      expect(finalizeComment(once).text).toBe(once)
    }
  })

  it('keeps only evidence inside the repository', () => {
    expect(filterEvidence([
      { kind: 'file', url: 'https://evil.example/x', note: '' },
      { kind: 'issue', url: 'https://github.com/LuizAsFight/poc-mastra/issues/9', note: '' },
    ])).toHaveLength(1)
    const keep = (url: string) => filterEvidence([{ kind: 'file', url, note: '' }]).length === 1
    expect(keep('https://github.com/LuizAsFight/poc-mastra/blob/main/src/policy.ts')).toBe(true)
    expect(keep('https://github.com/LuizAsFight/poc-mastra/../../evil/x')).toBe(false)
    expect(keep('https://github.com/LuizAsFight/poc-mastra/%2e%2e/%2e%2e/evil/x')).toBe(false)
    expect(keep('https://github.com/LuizAsFight/poc-mastra/x) [click](https://evil.example')).toBe(false)
    expect(keep('https://github.com/LuizAsFight/poc-mastra-evil/x')).toBe(false)
    expect(keep('https://github.com.evil.example/LuizAsFight/poc-mastra/x')).toBe(false)
    expect(keep('not a url')).toBe(false)
  })

  it('decides author trust from association and the operator list only', () => {
    expect(authorTrust({ authorLogin: 'ana', authorAssociation: 'CONTRIBUTOR' }, []).team).toBe(false)
    expect(authorTrust({ authorLogin: 'ana', authorAssociation: 'NONE' }, ['ana'])).toEqual({ team: true, source: 'lista do operador' })
    expect(authorTrust({ authorLogin: 'x', authorAssociation: 'OWNER' }, [])).toEqual({ team: true, source: 'GitHub: OWNER' })
  })

  it('applies the autonomy criteria', () => {
    expect(autonomy(base).eligible).toBe(true)
    const outside = autonomy({ ...base, team: false })
    expect(outside.eligible).toBe(false)
    expect(unmet(outside)).toEqual([{ id: 'author', label: 'autor de fora nunca é elegível', met: false }])
    expect(unmet(autonomy({ ...base, autoExec: false }))).toEqual([{ id: 'switch', label: MSG.autoExecOff, met: false }])
    expect(unmet(autonomy({ ...base, type: 'enhancement' })).map((c) => c.id)).toEqual(['type'])
    expect(unmet(autonomy({ ...base, type: 'bug', codeEvidence: 0 })).map((c) => c.id)).toEqual(['evidence'])
    expect(autonomy({ ...base, type: 'bug', codeEvidence: 1 }).eligible).toBe(true)
    expect(unmet(autonomy({ ...base, risk: 'medium' })).map((c) => c.id)).toEqual(['effort-risk'])
    expect(unmet(autonomy({ ...base, touchesSensitive: true })).map((c) => c.id)).toEqual(['effort-risk'])
    expect(unmet(autonomy({ ...base, deliveriesToday: 3 })).map((c) => c.id)).toEqual(['daily'])
    expect(unmet(autonomy({ ...base, confidence: 79 })).map((c) => c.id)).toEqual(['confidence'])
  })

  it('packages only what the team wrote', () => {
    const c = (authorAssociation: string) => ({ authorLogin: 'u', authorAssociation, body: 'b', createdAt: issue.createdAt })
    const withComments = { ...issue, comments: [c('OWNER'), c('NONE'), c('NONE')], commentsCount: 3 }
    const pkg = buildPackage({ issue: withComments, draft, teamLogins: [], roundId: 'r1' })
    expect(pkg.comments).toHaveLength(1)
    expect(pkg.omittedOutsideComments).toBe(2)
    expect(pkg.omittedNote).toBe('2 comentários de fora omitidos')
    expect(pkg.issue).toEqual({ repo: POC_REPO, number: 12, url: issue.url })
    expect(pkg.criteriaMet).toEqual(['author'])
    expect(pkg.wouldPublish).toEqual({ labels: draft.labels, comment: 'Triaged and handed to automated execution.' })
  })

  it('applies the free rules', () => {
    expect(freeRule({ ...issue, isPullRequest: true }, null)).toBe('pull_request')
    expect(freeRule({ ...issue, authorType: 'Bot' }, null)).toBe('bot')
    expect(freeRule({ ...issue, state: 'closed' }, null)).toBe('closed')
    expect(freeRule({ ...issue, locked: true }, null)).toBe('locked')
    expect(freeRule(issue, issue.updatedAt)).toBe('unchanged')
    expect(freeRule(issue, '2026-12-22T10:00:00Z')).toBeNull()
  })

  it('expires drafts and detects issue changes', () => {
    expect(isExpired('2026-12-27T17:05:00Z', new Date('2026-12-28T12:00:00Z'))).toBe(true)
    expect(isExpired('2026-12-27T17:05:00Z', new Date('2026-12-27T17:04:00Z'))).toBe(false)
    expect(isExpired('not a date', new Date('2026-12-27T17:04:00Z'))).toBe(true)
    expect(issueChanged(issue, { ...issue, commentsCount: issue.commentsCount + 1 })).toBe(true)
    expect(issueChanged(issue, { ...issue, updatedAt: '2026-12-22T11:00:00Z' })).toBe(true)
    expect(issueChanged(issue, { ...issue, state: 'closed' })).toBe(true)
    expect(issueChanged(issue, { ...issue })).toBe(false)
  })

  it('computes cost and day keys', () => {
    expect(costUsd('anthropic/claude-haiku-5.5', 40_000, 5_000)).toBeCloseTo(0.0065, 6)
    expect(() => costUsd('unknown/model', 1, 1)).toThrow('unknown/model')
    expect(dayKey(new Date('2026-12-23T02:00:00Z'), 'America/Sao_Paulo')).toBe('2026-12-22')
    expect(dayKey(new Date('2026-12-23T02:30:00Z'), 'America/Sao_Paulo')).toBe('2026-12-22')
  })
})

describe('config', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.resetModules() })
  it('refuses a model without a price', async () => {
    for (const k of ['TRIAGE_MODEL', 'JUDGE_MODEL', 'EMBEDDING_MODEL']) {
      vi.resetModules(); vi.unstubAllEnvs(); vi.stubEnv(k, 'acme/no-price')
      await expect(import('../src/config')).rejects.toThrow('acme/no-price')
    }
  })
  it('refuses out-of-range thresholds', async () => {
    for (const [k, v] of [['MIN_CONFIDENCE', '101'], ['AUTO_EXEC_MIN_CONFIDENCE', '-1'], ['NEAR_DUPLICATE', '95'], ['DUPLICATE_MIN', '1.5'], ['INJECTION_THRESHOLD', '-0.1']]) {
      vi.resetModules(); vi.unstubAllEnvs(); vi.stubEnv(k, v)
      await expect(import('../src/config')).rejects.toThrow()
    }
  })
})

describe('tidy model output', () => {
  it('clips topic to 8 words and done criteria to 3, clamps confidence', async () => {
    const { tidySpec, tidyConfidence } = await import('../src/policy')
    const s = tidySpec({ topic: 'one two three four five six seven eight nine ten', doneCriteria: ['a', 'b', 'c', 'd'] })
    expect(s.topic).toBe('one two three four five six seven eight')
    expect(s.doneCriteria).toEqual(['a', 'b', 'c'])
    expect([tidyConfidence(87.6), tidyConfidence(140), tidyConfidence(-3)]).toEqual([88, 100, 0])
  })
})
