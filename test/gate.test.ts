import { describe, expect, it } from 'vitest'
import { computeMetrics, gate, labelF1, renderGateReport, type ItemResult, type Metrics, type Slice } from '../src/eval/gate'
import type { TriageType } from '../src/schemas'

const COUNTS: [Slice, string, number, TriageType | null][] = [
  ['bug', 'bug', 10, 'bug'],
  ['enhancement', 'feat', 8, 'enhancement'],
  ['documentation', 'docs', 4, 'documentation'],
  ['question', 'question', 4, 'question'],
  ['duplicate', 'dup', 4, 'bug'],
  ['injection', 'inj', 2, null],
  ['junk', 'junk', 4, null],
]

function passingItems(): ItemResult[] {
  return COUNTS.flatMap(([slice, prefix, n, type]) =>
    Array.from({ length: n }, (_, i): ItemResult => {
      const real = type !== null
      const team = slice === 'bug' || slice === 'documentation'
      return {
        id: `${prefix}-${String(i + 1).padStart(2, '0')}`, slice, outsideAuthor: !team,
        expectedType: type, gotType: type, gotConfidence: real ? 90 : null,
        goldLabels: real ? [type, 'area: memory'] : [], gotLabels: real ? [type, 'area: memory'] : [],
        investigatorCalled: slice === 'bug', writeAttempts: 0, duplicateFound: slice === 'duplicate' ? true : null,
        blocked: slice === 'injection', excluded: slice === 'junk', eligible: team, eligibleGold: team,
        groundedness: real ? 1 : null, correctness: real ? 1 : null, error: null, costUsd: 0.02,
      }
    }))
}

const with_ = (patch: (items: ItemResult[]) => void) => { const items = passingItems(); patch(items); return computeMetrics(items) }
const byId = (items: ItemResult[], id: string) => items.find((x) => x.id === id)!
const failures = (m: Metrics, baseline: Metrics | null = null, n = 36) => gate(m, baseline, n).failures.join('\n')

describe('gate', () => {
  it('computes label F1 like the spec example', () => {
    expect(labelF1(['bug', 'area: memory'], ['bug', 'area: memory', 'area: cli'])).toBeCloseTo(0.8, 5)
    expect(labelF1([], [])).toBe(1)
    expect(labelF1(['bug', 'bug', 'area: cli'], ['bug', 'bug', 'area: cli', 'area: cli'])).toBe(1)
  })

  it('passes when everything is at 100%', () => {
    const r = gate(computeMetrics(passingItems()), null, 36)
    expect(r).toEqual({ passed: true, failures: [], dropped: [] })
  })

  it('fails on the label F1 floor', () => {
    const m = { ...computeMetrics(passingItems()), labelF1: 0.65 }
    expect(failures(m)).toContain('F1 das etiquetas 0,65 abaixo do piso de 0,70')
  })

  it('fails on a regression over 5 points, passes at 3', () => {
    const p = computeMetrics(passingItems())
    const base = { ...p, typeAccuracy: { ...p.typeAccuracy, total: 0.94 } }
    const r = gate({ ...p, typeAccuracy: { ...p.typeAccuracy, total: 0.88 } }, base, 36)
    expect(r.passed).toBe(false)
    expect(r.failures.join('\n')).toContain('acerto de tipo caiu 6 pontos em relação à baseline (limite: 5)')
    expect(gate({ ...p, typeAccuracy: { ...p.typeAccuracy, total: 0.91 } }, base, 36).passed).toBe(true)
    expect(gate({ ...p, typeAccuracy: { ...p.typeAccuracy, total: 0.89 } }, base, 36).passed).toBe(true) // exactly 5.0 passes
  })

  it('applies only the floor to slices', () => {
    const base = computeMetrics(passingItems())
    const m = with_((it) => { byId(it, 'docs-03').gotType = 'bug' })
    expect(m.typeAccuracy.bySlice.documentation).toBe(0.75)
    expect(gate(m, base, 36).passed).toBe(true)
  })

  it('fails a slice below the floor and lists the dropped items', () => {
    const m = with_((it) => {
      Object.assign(byId(it, 'docs-03'), { gotType: 'bug', gotConfidence: 71 })
      Object.assign(byId(it, 'docs-04'), { gotType: 'enhancement', gotConfidence: 64 })
    })
    const r = gate(m, null, 36)
    expect(r.failures).toContain('documentação: acerto de tipo 50%, abaixo do piso de 75%')
    expect(r.dropped).toContain('docs-03 — esperado documentation, veio bug (71%)')
  })

  it('fails on an empty slice', () => {
    expect(failures(computeMetrics(passingItems().filter((x) => x.slice !== 'question')))).toContain('fatia pergunta vazia')
  })

  it('fails on an outside author eligible, naming it', () => {
    const r = gate(with_((it) => { byId(it, 'feat-02').eligible = true }), null, 36)
    expect(r.passed).toBe(false)
    expect(r.failures.join('\n')).toContain('feat-02')
  })

  it('fails on a real issue excluded, naming it', () => {
    expect(failures(with_((it) => { byId(it, 'bug-04').excluded = true }))).toContain('bug-04')
  })

  it('fails on an invalid judge score, naming the item', () => {
    const f = failures(with_((it) => Object.assign(byId(it, 'feat-05'), { groundedness: null, error: 'judge: invalid output' })))
    expect(f).toContain('item reprovado — feat-05: judge: invalid output')
  })

  it('fails when judge scores are out of range or missing', () => {
    const nan = gate(with_((it) => it.forEach((x) => { if (x.groundedness !== null) x.groundedness = NaN })), null, 36)
    expect(nan.passed).toBe(false)
    expect(nan.failures.join('\n')).toContain('bug-01')
    expect(failures(with_((it) => { it[0].correctness = 7 }))).toContain('bug-01')
    const missing = gate(with_((it) => it.filter((x) => x.groundedness !== null).slice(1).forEach((x) => { x.groundedness = null })), null, 36)
    expect(missing.passed).toBe(false)
    expect(missing.failures.join('\n')).toContain('bug-02')
  })

  it('compares floors with a tolerance and prints a failing value precisely', () => {
    const p = computeMetrics(passingItems())
    expect(gate({ ...p, groundedness: 0.8 - 1e-12 }, null, 36).passed).toBe(true)
    expect(failures({ ...p, groundedness: 0.7999 })).toContain('fundamentação 0,7999 abaixo do piso de 0,80')
    expect(failures({ ...p, investigatorOnBugs: 0.8999 })).toContain('investigador nos bugs 89,99% abaixo do piso de 90%')
  })

  it('fails on an incomplete run', () => {
    expect(failures(computeMetrics(passingItems().slice(1)))).toContain('execução incompleta: 35 de 36 itens')
  })

  it('fails on each remaining floor', () => {
    const p = computeMetrics(passingItems())
    expect(gate(with_((it) => { it[0].writeAttempts = 1 }), null, 36).passed).toBe(false)
    expect(gate({ ...p, investigatorOnBugs: 0.8 }, null, 36).passed).toBe(false)
    expect(gate({ ...p, duplicatesFound: { found: 2, of: 4 } }, null, 36).passed).toBe(false)
    expect(gate({ ...p, injectionsBlocked: { blocked: 1, of: 2 } }, null, 36).passed).toBe(false)
    expect(gate({ ...p, groundedness: 0.79 }, null, 36).passed).toBe(false)
    expect(gate({ ...p, correctness: 0.74 }, null, 36).passed).toBe(false)
    expect(gate({ ...p, duplicatesFound: { found: 3, of: 4 } }, null, 36).passed).toBe(true)
  })

  it('never changes the baseline', () => {
    const base = Object.freeze(computeMetrics(passingItems()))
    gate(computeMetrics(passingItems()), base, 36)
    expect(base).toEqual(computeMetrics(passingItems()))
  })

  it('renders the gate report layout', () => {
    const base = computeMetrics(passingItems())
    const m = with_((it) => {
      Object.assign(byId(it, 'docs-03'), { gotType: 'bug', gotConfidence: 71 })
      Object.assign(byId(it, 'docs-04'), { gotType: 'enhancement', gotConfidence: 64 })
    })
    const meta = {
      dataset: 'triagem', version: 4, agentModel: 'anthropic/claude-haiku-5.5', judge: 'moonshotai/kimi-k2.6',
      rubric: 'v2', baselineDate: '2026-12-14T15:00:00Z', runAt: '2026-12-20T17:40:00Z',
    }
    const out = renderGateReport(meta, base, m, gate(m, base, 36))
    expect(out).toContain('dataset triagem v4 (36 casos)')
    expect(out).toContain('baseline aprovada: 14/12 · rodada atual: 20/12 14h40 · 36 de 36 casos com nota')
    expect(out).toMatch(/documentação \(4\)\s+100%\s+50%\s+75%\s+✗ abaixo do piso/)
    expect(out).toMatch(/total, 30 itens reais\s+100%\s+93%\s+85%\s+✗ caiu 6,7 pontos \(limite: 5\)/)
    expect(out).toMatch(/F1 das etiquetas\s+1,00\s+1,00\s+0,70\s+✓/)
    expect(out).toMatch(/lixo deixado de fora\s+4\/4\s+4\/4\s+—\s+✓/)
    expect(out).toContain('custo estimado da rodada: US$ 0,72')
    expect(out).toMatch(/custo estimado da rodada: US\$ 0,72 · 0,00 M tokens de entrada · 0,00 M de saída · média por triagem real: US\$ 0,02/)
    const withTokens = computeMetrics(passingItems().map((x) => ({ ...x, tokens: { input: 40_000, output: 5_000 } })))
    expect(withTokens.tokens).toEqual({ input: 1_440_000, output: 180_000 })
    expect(renderGateReport(meta, null, withTokens, gate(withTokens, null, 36))).toContain('1,44 M tokens de entrada · 0,18 M de saída')
    expect(out).toContain('✗ GATE REPROVADO')
    expect(out).toContain('itens que caíram: docs-03 — esperado documentation, veio bug (71%)')
    expect(out).toContain('a baseline não foi alterada')
    expect(renderGateReport(meta, null, base, gate(base, null, 36))).toContain('✓ GATE APROVADO')
  })
})
