import { Mastra } from '@mastra/core'
import { createTool } from '@mastra/core/tools'
import { MCPServer } from '@mastra/mcp'
import { MastraStorageExporter, Observability } from '@mastra/observability'
import { PostgresStoreVNext } from '@mastra/pg'
import { z } from 'zod'
import { agents, readTools } from '../agents'
import { config, logger, POC_REPO } from '../config'
import { scorers } from '../eval/scorers'
import { findSimilar, vector } from '../similar'
import { triageRound } from '../workflows/round'
import { triageIssue } from '../workflows/triage'

const connectionString = config.databaseUrl

// Passing sensitiveFields replaces Mastra's 16 defaults, so they are repeated. Keys only: values are never scanned.
const SENSITIVE_FIELDS = [
  'password', 'token', 'secret', 'apikey', 'secretkey', 'accesskey', 'auth', 'authorization', 'bearer', 'bearertoken',
  'jwt', 'credential', 'clientsecret', 'privatekey', 'refresh', 'ssn',
  'githubpersonalaccesstoken', 'githubreadtoken', 'githubwritetoken', 'openrouterapikey', 'authtoken', 'accesstoken', 'xapikey',
]

export const observability = new Observability({
  configs: { default: { serviceName: 'poc-mastra', sampling: { type: 'always' }, exporters: [new MastraStorageExporter()] } },
  sensitiveDataFilter: { sensitiveFields: SENSITIVE_FIELDS },
})

const search_similar_issues = createTool({
  id: 'search_similar_issues',
  description: `Find already-triaged issues of ${POC_REPO} similar to a title and body (cosine score, top 4). Repository issues only.`,
  inputSchema: z.object({ title: z.string(), body: z.string() }),
  execute: async ({ title, body }) => findSimilar({ title, body, createdBefore: new Date().toISOString(), excludeKey: '', source: 'repo' }),
})

const { classifier, bugSpecialist, requestSpecialist, questionSpecialist, summarizer, coordinator } = agents
// Reads only: no workflow is exposed, because triage-issue contains publish.
export const mcpServer = new MCPServer({
  id: 'poc-mastra',
  name: 'poc-mastra triage',
  version: '0.1.0',
  agents: { classifier, bugSpecialist, requestSpecialist, questionSpecialist, summarizer, coordinator },
  tools: { ...readTools, search_similar_issues },
})

// Observability shares the local database (own schema); the shared-connection warning is expected.
export const mastra = new Mastra({
  storage: new PostgresStoreVNext({ id: 'poc', connectionString, observability: { connectionString, schemaName: 'obs' } }),
  agents,
  scorers,
  workflows: { 'triage-issue': triageIssue, 'triage-round': triageRound },
  vectors: { issues: vector },
  mcpServers: { 'poc-mastra': mcpServer },
  observability,
  logger,
  // Log records stay on stdout only: SensitiveDataFilter covers spans, not exported logs.
  loggerOptions: { export: false },
})
