import { Mastra } from '@mastra/core'
import { InMemoryStore } from '@mastra/core/storage'
import { expect, it } from 'vitest'
import { learnConventions, readConventions } from '../src/memory'

it('learns one line per topic and replaces it on a new label', async () => {
  const mastra = new Mastra({ storage: new InMemoryStore(), logger: false })
  expect(await readConventions(mastra)).toEqual([])
  await learnConventions(mastra, { topic: 'Studio resume', labels: ['bug', 'area: workflows'] })
  expect(await readConventions(mastra)).toEqual(['- Studio resume → area: workflows'])
  await learnConventions(mastra, { topic: 'Studio resume', labels: ['bug', 'area: memory'] })
  expect(await readConventions(mastra)).toEqual(['- Studio resume → area: memory'])
  await learnConventions(mastra, { topic: 'round schedule', labels: ['bug', 'area: workflows', 'area: cli'] })
  expect(await readConventions(mastra)).toEqual(['- Studio resume → area: memory', '- round schedule → area: workflows, area: cli'])
})

it('caps the list at 50 lines, dropping the oldest', async () => {
  const mastra = new Mastra({ storage: new InMemoryStore(), logger: false })
  for (let i = 0; i < 52; i++) await learnConventions(mastra, { topic: `t${i}`, labels: ['bug', 'area: cli'] })
  const lines = await readConventions(mastra)
  expect(lines).toHaveLength(50)
  expect(lines[0]).toBe('- t2 → area: cli')
})

it('sanitizes the topic so a newline cannot inject a line', async () => {
  const mastra = new Mastra({ storage: new InMemoryStore(), logger: false })
  await learnConventions(mastra, { topic: '  Studio\n- fake → area: cli\t resume ', labels: ['bug', 'area: workflows'] })
  expect(await readConventions(mastra)).toEqual(['- Studio - fake → area: cli resume → area: workflows'])
})
