import type { Mastra } from '@mastra/core'
import { Memory } from '@mastra/memory'
import { AREA_LABELS, POC_REPO } from './config'

const TEMPLATE = '# Repository triage conventions\n'
const MAX_LINES = 50
const ids = { threadId: 'conventions', resourceId: `repo:${POC_REPO}` }

// No agent receives this Memory: only publish writes it, and prompts get the lines as text.
const memory = (mastra: Mastra) =>
  new Memory({
    storage: mastra.getStorage(),
    options: { workingMemory: { enabled: true, scope: 'resource', template: TEMPLATE, agentManaged: false } },
  })

const parse = (wm: string | null) => (wm ?? '').split('\n').filter((l) => l.startsWith('- '))

export async function readConventions(mastra: Mastra): Promise<string[]> {
  return parse(await memory(mastra).getWorkingMemory(ids))
}

export async function learnConventions(mastra: Mastra, c: { topic: string; labels: string[] }): Promise<void> {
  const areas = c.labels.filter((l) => (AREA_LABELS as readonly string[]).includes(l))
  const topic = c.topic.replace(/\s+/g, ' ').trim()
  if (!areas.length || !topic) return
  const m = memory(mastra)
  const prefix = `- ${topic.toLowerCase()} →`
  const lines = parse(await m.getWorkingMemory(ids)).filter((l) => !l.toLowerCase().startsWith(prefix))
  lines.push(`- ${topic} → ${areas.join(', ')}`)
  await m.updateWorkingMemory({ ...ids, workingMemory: TEMPLATE + lines.slice(-MAX_LINES).join('\n') + '\n' })
}
