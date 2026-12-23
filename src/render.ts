import { existsSync, readFileSync } from 'node:fs'
import { STEPS } from './agents'
import { config, MSG, POC_REPO } from './config'
import type { Highlight, RoundReport } from './workflows/round'
import type { Draft, ExecutionPackage, SkipReason, TriageResult } from './schemas'

export type StepLine = { ok: boolean; label: string; detail: string }

const tty = () => !!process.stdout.isTTY
const paint = (code: number) => (s: string) => (tty() ? `\x1b[${code}m${s}\x1b[0m` : s)
const bold = paint(1)
const dim = paint(2)
const green = paint(32)
const red = paint(31)
const yellow = paint(33)
const mark = (ok: boolean) => (ok ? green('✓') : red('✗'))

const nf = (min: number, max = min) => new Intl.NumberFormat('pt-BR', { minimumFractionDigits: min, maximumFractionDigits: max })
const int = (n: number) => nf(0).format(n)
const score = (n: number) => nf(2).format(n)
export const usd = (n: number) => `US$ ${nf(n < 0.01 ? 3 : 2).format(n)}`
const secs = (ms: number) => {
  const s = Math.round(ms / 1000)
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`
}
/** `27/12 às 14h05`, in the configured timezone. */
export function when(iso: string | Date): string {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('pt-BR', { timeZone: config.timezone, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date(iso))
      .map((x) => [x.type, x.value]),
  )
  return `${p.day}/${p.month} às ${p.hour}h${p.minute}`
}
const row = (label: string, value: string | number, detail = '') => `${label.padEnd(40)}${String(value).padEnd(4)}${detail}`.trimEnd()
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

export function traceUrl(id: string): string {
  let host = 'localhost'
  let port = 4111
  try {
    if (existsSync('.mastra/dev.lock')) ({ host = host, port = port } = JSON.parse(readFileSync('.mastra/dev.lock', 'utf8')))
  } catch {
    // a broken lock file means the default port
  }
  return `http://${host}:${port}/traces/${id}`
}

// ---------- draft ----------

const SPECIALIST_LABEL: Record<string, string> = {
  bugSpecialist: 'Especialista de bug',
  requestSpecialist: 'Especialista de pedidos',
  questionSpecialist: 'Especialista de perguntas',
  pretriage: 'Pré-triagem',
}

/** The step lines of the draft view, read back from the draft. */
export function draftSteps(d: Draft): StepLine[] {
  if (d.kind === 'duplicate') {
    const dup = d.duplicates[0]
    return [{ ok: true, label: 'Pré-triagem', detail: `duplicata quase certa de ${dup?.ref ?? '?'} (${score(dup?.score ?? 0)}) · sem investigação` }]
  }
  const inv = d.investigation
  return [
    { ok: true, label: 'Checagem de manipulação', detail: 'nada encontrado' },
    { ok: !d.uncertain, label: 'Classificação', detail: `${d.type} · confiança ${d.confidence}%${d.uncertain ? ` · ${MSG.uncertain}` : ''}` },
    {
      ok: !inv || inv.status === 'complete',
      label: SPECIALIST_LABEL[d.specialist] ?? d.specialist,
      detail: inv ? `chamou o investigador (${inv.steps} de ${STEPS.investigator} passos${inv.status === 'complete' ? '' : ` · ${inv.status}`})` : 'sem investigador',
    },
    { ok: true, label: 'Resumidor', detail: 'rascunho pronto' },
  ]
}

const topicLine = (d: Draft) => {
  const areas = d.labels.filter((l) => l.startsWith('area: '))
  return d.topic.trim() && areas.length ? `${d.topic.trim()} → ${areas.join(', ')}` : ''
}

export function renderDraft(d: Draft, steps: StepLine[], trace: string, error?: string): string {
  const out = [
    bold(
      `Triagem da issue #${d.issue.number} · ${d.repo} · ${d.trust.team ? 'autor do time' : 'autor de fora'} · ` +
        `modo: ${d.routing === 'rule' ? 'regra fixa' : 'supervisor'} · ${d.mode === 'publish' ? 'publicação real' : 'simulação'}`,
    ),
    `"${d.issue.title}"`,
    '',
    ...steps.map((s) => `${mark(s.ok)} ${s.label.padEnd(26)} ${s.detail}`),
    '',
    `Etiquetas propostas   ${d.labels.join('  ')}`,
  ]
  if (d.duplicates.length) {
    out.push('', 'Possíveis duplicatas', ...d.duplicates.map((x) => `  ${x.ref.padEnd(4)} ${score(x.score)}  ${x.title}`))
  }
  out.push('', bold(`Comentário (${int(d.chars)} / ${int(1200)} caracteres · inglês)`), d.comment)
  if (d.evidence.length) out.push('', 'Evidências', ...d.evidence.map((e, k) => `  ${k + 1}  ${e.url.replace(/^https:\/\//, '')}`))
  if (d.notes.length) out.push('', ...d.notes.map((n) => yellow(`! ${n}`)))
  out.push(
    '',
    `Execução automática: ${d.autonomy.eligible ? 'elegível' : 'não elegível'}`,
    ...d.autonomy.criteria.map((c) => `  ${c.met ? `${mark(true)} cumpre    ` : `${mark(false)} não cumpre`}  ${c.label}`),
  )
  const topic = topicLine(d)
  if (topic) out.push('', `Ao aprovar, a memória do repositório aprende: "${topic}"`)
  out.push(
    '',
    dim(`Custo ${usd(d.usage.costUsd)} · ${int(d.usage.inputTokens)} tokens de entrada / ${int(d.usage.outputTokens)} de saída · ${secs(d.durationMs)}`),
    `Rastro: ${trace}`,
  )
  if (error) out.push('', red(`✗ ${error}`))
  out.push('', bold(`‖  Aguardando sua decisão — rascunho válido até ${when(d.expiresAt)}`), '   a aprovar    e editar    r reprovar')
  return out.join('\n')
}

// ---------- decision and its variants ----------

/** `issueNumber`: for outcomes that carry no draft (skipped, refused). */
export function renderDecision(r: TriageResult, trace: string, issueNumber?: number): string {
  const n = r.draft?.issue.number ?? r.pkg?.issue.number ?? issueNumber
  const tail = [
    ...(r.conventionLearned ? [`Memória do repositório: convenção "${r.conventionLearned}" registrada`] : []),
    ...(r.deniedTools?.length ? [yellow(`Ferramentas negadas ao investigador: ${r.deniedTools.join(', ')}`)] : []),
    `Rastro: ${trace}`,
  ]
  switch (r.outcome) {
    case 'simulated':
      return [
        `${mark(true)} Aprovado por você · ${when(new Date())}`,
        `${mark(true)} Rascunho válido: a issue #${n} não mudou desde o rascunho`,
        '',
        bold('Simulação — nada foi publicado.'),
        r.reason ?? '',
        r.reason?.includes('GITHUB_WRITE_TOKEN')
          ? `Para publicar em ${POC_REPO}, configure GITHUB_WRITE_TOKEN (só com acesso às issues do POC) e aprove de novo.`
          : `Para publicar em ${POC_REPO}, rode de novo com a publicação real ligada (--publish).`,
        '',
        `Isto é o que seria publicado em #${n}`,
        `  Etiquetas   ${r.wouldPublish?.labels.join('  ') ?? ''}`,
        `  Comentário  (${int(r.wouldPublish?.comment.length ?? 0)} caracteres)`,
        r.wouldPublish?.comment ?? '',
        '',
        `Chamadas de escrita ao GitHub: ${r.fakeWrites}`,
        ...tail,
      ].join('\n')
    case 'published':
      return [r.message ? `${mark(true)} ${r.message}: ${r.url ?? ''}` : `${mark(true)} Publicado em #${n}: ${r.url}`, ...tail].join('\n')
    case 'refused':
      return [`${mark(false)} Recusado: ${r.message}`, ...tail].join('\n')
    case 'rejected':
      return [`${mark(true)} Reprovado por você${r.reason ? ` · motivo: ${r.reason}` : ''}`, 'Nada foi publicado; a decisão ficou no histórico.', ...tail].join('\n')
    case 'blocked':
      return [
        `${mark(false)} ${r.message ?? MSG.blocked}`,
        r.excerpt ? `  trecho: "${r.excerpt}"${r.score === undefined ? '' : ` (${score(r.score)})`}` : `  motivo: ${r.reason ?? '?'}`,
        'Nenhum rascunho foi feito.',
        ...tail,
      ].join('\n')
    case 'delivered':
      return [`${mark(true)} ${r.message ?? MSG.simulatedDelivery}`, ...(r.pkg ? pkgLines(r.pkg) : []), ...tail].join('\n')
    case 'skipped':
      return [
        `– Fora da triagem: ${SKIP_LABEL[r.reason ?? ''] ?? r.reason}${r.message ? ` (${r.message})` : ''}`,
        `Para mandar para a triagem completa: npm run triage -- ${n ?? '<n>'} --force`,
        ...tail,
      ].join('\n')
  }
}

const SOURCE: Record<string, string> = {
  'GitHub: OWNER': 'dono do repositório (registrado pelo GitHub)',
  'GitHub: MEMBER': 'membro da organização (registrado pelo GitHub)',
  'GitHub: COLLABORATOR': 'colaborador (registrado pelo GitHub)',
  'lista do operador': 'lista do time do operador (TEAM_LOGINS)',
}
function pkgLines(p: ExecutionPackage): string[] {
  return [
    `  pacote #${p.issue.number} · tipo, resumo, ${plural(p.evidence.length, 'evidência', 'evidências')}, ` +
      `${plural(p.doneCriteria.length, 'critério de pronto sugerido', 'critérios de pronto sugeridos')}`,
    `  autor: ${SOURCE[p.trust.source] ?? p.trust.source}${p.omittedNote ? ` · ${p.omittedNote}` : ''}`,
  ]
}

// ---------- round ----------

const SKIP_LABEL: Record<string, string> = {
  pull_request: 'pull request',
  bot: 'bot',
  closed: 'fechada',
  locked: 'travada',
  unchanged: 'já triada sem mudança',
  junk: 'lixo',
  blocked: 'bloqueada por manipulação',
  'gave-up': `falhou ${config.maxAttempts} vezes; triagem manual`,
} satisfies Record<SkipReason, string> & Record<string, string>
const RELATION: Record<string, string> = {
  'GitHub: OWNER': 'dono', 'GitHub: MEMBER': 'membro', 'GitHub: COLLABORATOR': 'colaborador', 'GitHub: CONTRIBUTOR': 'contribuidor',
  'GitHub: NONE': 'nenhuma relação', 'lista do operador': 'lista do operador',
}

function highlights(r: RoundReport): string[] {
  const head = (h: Highlight) => `  #${h.number} ${h.trust.team ? 'time' : 'de fora'} · ${RELATION[h.trust.source] ?? h.trust.source}  ${h.type} · ${h.title}`
  const outside = r.waiting.filter((h) => !h.trust.team)
  const lines = [
    ...r.eligible.flatMap((h) => [head(h), `      ${h.criteria.map((c) => `${mark(true)} ${c.label}`).join('  ')}`]),
    ...r.waiting.filter((h) => h.trust.team).flatMap((h) => [
      head(h),
      `      → aguardando aprovação: ${h.criteria.filter((c) => !c.met).map((c) => (c.id === 'switch' ? c.label : `não cumpre "${c.label}"`)).join(' · ')}`,
    ]),
    ...(outside.length ? [`  ${nums(outside.map((h) => h.number))} de fora → aguardando aprovação: autor de fora nunca é elegível`] : []),
  ]
  return lines.length ? ['', bold('Destaques da política de autonomia'), ...lines] : []
}
const stamp = (iso: string) =>
  new Intl.DateTimeFormat('sv-SE', { timeZone: config.timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(iso))
const nums = (ns: number[]) => ns.map((n) => `#${n}`).join(' ')

/** Every indented count is a leaf and the leaves sum to `collected` (roundTotalsOk); '→' marks the carry-over into the next section. */
export function renderRound(r: RoundReport, trace?: string): string {
  const cron = config.roundCron === '0 * * * *' ? 'a cada hora' : `cron ${config.roundCron}`
  const free = Object.keys(SKIP_LABEL).filter((k) => k !== 'junk' && r.skipped[k as SkipReason]?.length) as SkipReason[]
  const freeCount = free.reduce((a, k) => a + r.skipped[k].length, 0)
  const junk = r.skipped.junk ?? []
  const pre = r.collected - freeCount - r.deferredByLimit
  const proceeding = pre - junk.length - r.nearDuplicates.length
  const optional = (n: number, line: () => string) => (n ? [line()] : [])
  const out = [
    bold(`Rodada ${stamp(r.startedAt)} · ${POC_REPO} · agenda: ${cron} · ${r.mode === 'publish' ? 'publicação real' : 'simulação'} · ` +
      `execução automática: ${r.autoExec ? 'ligada' : 'desligada'}`),
    r.since ? `issues alteradas desde a rodada concluída em ${when(r.since)}` : 'primeira rodada: todas as issues do repositório',
    '',
    row('Coletadas', r.collected, r.abnormal ? yellow(`${MSG.abnormalVolume}: acima de ${config.abnormalVolume}`) : ''),
    row('  regras sem custo', freeCount, free.map((k) => `${r.skipped[k].length} ${SKIP_LABEL[k]}`).join(' · ')),
    row(`  adiadas pelo limite (${config.roundLimit})`, r.deferredByLimit, r.deferredByLimit ? 'voltam na próxima rodada, as mais antigas primeiro' : ''),
    '',
    row('Pré-triagem', pre),
    row('  lixo', junk.length, nums(junk)),
    row('  duplicata quase certa', r.nearDuplicates.length, r.nearDuplicates.map((d) => `#${d.number} → ${d.of} (${score(d.score)})`).join(' · ') + (r.nearDuplicates.length ? ' · rascunho curto' : '')),
    row('  → seguem para a triagem completa', proceeding, r.pretriageFailed
      ? yellow('pré-triagem falhou; todas seguiram')
      : r.batchCalls ? `${plural(r.batchCalls, 'chamada', 'chamadas')} ao modelo para o lote · ${usd(r.batchCostUsd)}` : ''),
    '',
    row('Triagem completa', proceeding),
    row('  bloqueada por manipulação', r.blocked.length, r.blocked.map((b) => `#${b.number} "${b.excerpt.slice(0, 40)}${b.excerpt.length > 40 ? '…' : ''}"`).join(' · ')),
    row('  aguardando sua decisão', r.waiting.length, r.nearDuplicates.length ? `+ ${r.nearDuplicates.length} duplicata curta = ${r.waiting.length + r.nearDuplicates.length} no total` : ''),
    row('  elegível à execução', r.eligible.length),
    ...optional(r.failed.length, () => red(row('  falharam', r.failed.length, `${nums(r.failed)} · voltam na próxima rodada`))),
    ...optional(r.gaveUp.length, () => red(row(`  ${SKIP_LABEL['gave-up']}`, r.gaveUp.length, nums(r.gaveUp)))),
    ...optional(r.deferredByCost, () => row(`  adiadas pelo teto de custo (${usd(r.ceilingUsd)})`, r.deferredByCost, 'voltam na próxima rodada')),
    ...highlights(r),
  ]
  if (r.eligible.length) out.push('', bold('Entrega simulada — nada saiu do POC'), ...r.eligible.flatMap((e) => pkgLines(e.pkg)))
  out.push('', dim(`custo da rodada ${usd(r.costUsd)} de ${usd(r.ceilingUsd)} · ${secs(r.durationMs)}${trace ? ` · rastro: ${trace}` : ''}`))
  return out.join('\n')
}
