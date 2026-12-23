import { expect, test, vi } from 'vitest'

const findSimilar = vi.hoisted(() => vi.fn(async () => []))
vi.mock('../src/similar', async (orig) => ({ ...(await orig<typeof import('../src/similar')>()), findSimilar }))

import { mcpServer } from '../src/mastra/index'

test('the MCP server exposes only reads', async () => {
  const names = (await mcpServer.getToolListInfo()).tools.map((t) => t.name).sort()
  expect(names).toEqual(['ask_bugSpecialist', 'ask_classifier', 'ask_coordinator', 'ask_questionSpecialist', 'ask_requestSpecialist', 'ask_summarizer', 'get_file', 'read_issue', 'search_code', 'search_issues', 'search_similar_issues'])
  expect(names.join(' ')).not.toMatch(/publish|write|deliver|run_/)
})

test('search_similar_issues searches repository issues only, never dataset items', async () => {
  await mcpServer.executeTool('search_similar_issues', { title: 't', body: 'b' })
  expect(findSimilar).toHaveBeenCalledWith(expect.objectContaining({ source: 'repo' }))
})
