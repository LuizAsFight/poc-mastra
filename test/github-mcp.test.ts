import { execSync } from 'node:child_process'
import { afterAll, describe, expect, it } from 'vitest'
import { closeGithubMcp, githubMcp, MCP_ALLOW } from '../src/agents'
import { config } from '../src/config'

const hasImage = (() => {
  try {
    execSync(`docker image inspect ${config.githubMcpImage}`, { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

// tools/list works with a dummy token; nothing is read or written on GitHub.
describe.skipIf(!hasImage)('GitHub MCP server (real image)', () => {
  afterAll(closeGithubMcp)
  it('exposes exactly the four read tools', async () => {
    config.githubReadToken = 'dummy'
    expect(Object.keys(await githubMcp()).sort()).toEqual([...MCP_ALLOW].sort())
  }, 60_000)
})
