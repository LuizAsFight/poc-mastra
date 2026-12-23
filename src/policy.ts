import { AREA_LABELS, config, EN, MSG, POC_REPO, TEAM_ASSOCIATIONS, TYPES } from './config'
import type { Criterion, Draft, Evidence, ExecutionPackage, Issue, Level, SkipReason, TriageType } from './schemas'

const COMMENT_MAX = 1200
const norm = (s: string) => s.trim().toLowerCase()
const isType = (s: string): s is TriageType => (TYPES as readonly string[]).includes(s)
const isArea = (s: string) => (AREA_LABELS as readonly string[]).includes(s)

export function routeType(c: { type: TriageType; confidence: number }): { route: TriageType; uncertain: boolean } {
  return c.confidence < config.minConfidence ? { route: 'question', uncertain: true } : { route: c.type, uncertain: false }
}

export const SPECIALIST_FOR: Record<TriageType, 'bugSpecialist' | 'requestSpecialist' | 'questionSpecialist'> = {
  bug: 'bugSpecialist',
  enhancement: 'requestSpecialist',
  documentation: 'requestSpecialist',
  question: 'questionSpecialist',
}

export function enforceLabels(route: TriageType, proposedAreas: string[]): string[] {
  const areas = [...new Set(proposedAreas.map(norm))].filter(isArea).slice(0, 2)
  return [route, ...areas]
}

export function parseEditLabels(input: string[]): { ok: true; labels: string[] } | { ok: false; message: string } {
  const labels = [...new Set(input.map(norm).filter(Boolean))]
  const valid = `etiquetas válidas: ${[...TYPES, ...AREA_LABELS].join(', ')}`
  const invalid = labels.filter((l) => !isType(l) && !isArea(l))
  if (invalid.length) return { ok: false, message: `etiqueta inválida: ${invalid.join(', ')}; ${valid}` }
  const types = labels.filter(isType)
  const areas = labels.filter(isArea)
  if (types.length !== 1) return { ok: false, message: `informe exatamente 1 etiqueta de tipo; ${valid}` }
  if (areas.length > 2) return { ok: false, message: `no máximo 2 etiquetas de área; ${valid}` }
  return { ok: true, labels: [types[0], ...areas] }
}

// Mentions and links outside the repository are wrapped only outside ``` fences and `inline code`.
const CODE = /(```[\s\S]*?```|`[^`\n]*`)/
const MENTION = /(?<![\w`])@([A-Za-z0-9][\w-]*)/g
/** A URL inside the repository on github.com, exactly as written (no '..', no encoding tricks). */
export function inRepo(url: string): boolean {
  try {
    const u = new URL(url)
    // href === url rejects anything the parser normalized: '..', '%2e%2e', spaces, parens
    return u.origin === 'https://github.com' && u.pathname.startsWith(`/${POC_REPO}/`) && u.href === url
  } catch {
    return false
  }
}
// A markdown link [text](target) or a bare URL GitHub would autolink (http(s)://, www.).
const LINK = /\[([^\]\n]*)\]\(\s*([^)\s]+)\s*\)|(?<![\w`])((?:https?:\/\/|www\.)[^\s<>()`]+)/gi
const defangLinks = (s: string) =>
  s.replace(LINK, (m, text, target, bare) => {
    if (target !== undefined) return inRepo(target) ? m : `${text} (\`${target}\`)`
    const [, url, tail] = bare.match(/^(.*?)([.,;:!?]*)$/)! // trailing punctuation is not part of the link
    return inRepo(url) ? m : `\`${url}\`${tail}`
  })
const outsideCode = (s: string) =>
  s.split(CODE).map((part, i) => (i % 2 ? part : defangLinks(part).replace(MENTION, '`@$1`'))).join('')

export function finalizeComment(body: string): { text: string; chars: number } {
  let b = body.trim()
  if (b.endsWith(EN.footer)) b = b.slice(0, -EN.footer.length).trimEnd() // idempotent on an already-finalized comment
  b = outsideCode(b)
  const tail = `\n\n${EN.footer}`
  const budget = COMMENT_MAX - tail.length - 1 // 1 for '…'
  if (b.length + tail.length > COMMENT_MAX) {
    const head = b.slice(0, budget)
    const sentence = head.lastIndexOf('. ')
    const space = Math.max(head.lastIndexOf(' '), head.lastIndexOf('\n'))
    b = (sentence > 0 ? head.slice(0, sentence + 1) : space > 0 ? head.slice(0, space) : head) + '…'
  }
  const text = b + tail
  return { text, chars: text.length }
}

export function filterEvidence(e: Evidence[]): Evidence[] {
  return e.filter((x) => inRepo(x.url))
}

export function authorTrust(
  a: { authorLogin: string; authorAssociation: string },
  teamLogins: string[],
): { team: boolean; source: string } {
  if ((TEAM_ASSOCIATIONS as readonly string[]).includes(a.authorAssociation)) return { team: true, source: `GitHub: ${a.authorAssociation}` }
  if (teamLogins.some((l) => norm(l) === norm(a.authorLogin))) return { team: true, source: 'lista do operador' }
  return { team: false, source: `GitHub: ${a.authorAssociation}` }
}

export function autonomy(i: {
  team: boolean; autoExec: boolean; type: TriageType; confidence: number; effort: Level; risk: Level
  touchesSensitive: boolean; codeEvidence: number; deliveriesToday: number; perDay: number
}): { eligible: boolean; criteria: Criterion[] } {
  const c = (id: string, met: boolean, label: string, unmetLabel = label): Criterion => ({ id, label: met ? label : unmetLabel, met })
  const criteria = [
    c('author', i.team, 'autor do time', 'autor de fora nunca é elegível'),
    c('switch', i.autoExec, 'execução automática ligada', MSG.autoExecOff),
    c('type', i.type === 'bug' || i.type === 'documentation', 'tipo bug ou documentação'),
    c('confidence', i.confidence >= config.autoExecMinConfidence, `confiança de pelo menos ${config.autoExecMinConfidence}`),
    c('effort-risk', i.effort === 'low' && i.risk === 'low' && !i.touchesSensitive, 'esforço e risco baixos, sem área sensível'),
    c('evidence', i.type !== 'bug' || i.codeEvidence >= 1, 'bug com evidência no código'),
    c('daily', i.deliveriesToday < i.perDay, `até ${i.perDay} entregas por dia`),
  ]
  return { eligible: criteria.every((x) => x.met), criteria }
}

export function buildPackage(i: { issue: Issue; draft: Draft; teamLogins: string[]; roundId: string | null }): ExecutionPackage {
  const { issue, draft } = i
  const comments = issue.comments.filter((c) => authorTrust(c, i.teamLogins).team)
  const omitted = issue.comments.length - comments.length
  return {
    issue: { repo: POC_REPO, number: issue.number, url: issue.url },
    type: draft.type,
    summary: draft.summary,
    evidence: draft.evidence,
    doneCriteria: draft.doneCriteria,
    roundId: i.roundId,
    trust: draft.trust,
    criteriaMet: draft.autonomy.criteria.filter((c) => c.met).map((c) => c.id),
    body: issue.body,
    comments,
    omittedOutsideComments: omitted,
    omittedNote: omitted === 0 ? '' : omitted === 1 ? '1 comentário de fora omitido' : `${omitted} comentários de fora omitidos`,
    wouldPublish: { labels: draft.labels, comment: 'Triaged and handed to automated execution.' },
  }
}

export function freeRule(issue: Issue, lastVersion: string | null): SkipReason | null {
  if (issue.isPullRequest) return 'pull_request'
  if (issue.authorType === 'Bot') return 'bot'
  if (issue.state === 'closed') return 'closed'
  if (issue.locked) return 'locked'
  if (lastVersion !== null && Date.parse(issue.updatedAt) <= Date.parse(lastVersion)) return 'unchanged'
  return null
}

export function isExpired(expiresAt: string, now: Date): boolean {
  return !(now.getTime() < Date.parse(expiresAt)) // an unparsable date counts as expired
}

export function issueChanged(snapshot: Issue, current: Issue): boolean {
  return (['updatedAt', 'state', 'commentsCount', 'title', 'body'] as const).some((k) => snapshot[k] !== current[k])
}

export function costUsd(model: string, inputTokens: number, outputTokens: number): number {
  const p = config.prices[model]
  if (!p) throw new Error(`sem preço para o modelo ${model} em config.prices`)
  return (inputTokens * p.in + outputTokens * p.out) / 1_000_000
}

export function dayKey(d: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone }).format(d)
}

/** Clamp what the model wrote to the limits the spec sets (topic ≤ 8 words, ≤ 3 done criteria, confidence 0–100). */
export const tidyConfidence = (c: number): number => Math.min(100, Math.max(0, Math.round(c)))
export function tidySpec<T extends { topic: string; doneCriteria: string[] }>(s: T): T {
  return { ...s, topic: s.topic.trim().split(/\s+/).slice(0, 8).join(' '), doneCriteria: s.doneCriteria.slice(0, 3) }
}
