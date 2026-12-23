import { PinoLogger } from '@mastra/loggers'
import { z } from 'zod'

export const POC_REPO = 'LuizAsFight/poc-mastra'
export const TYPES = ['bug', 'enhancement', 'documentation', 'question'] as const
export const AREA_LABELS = [
  'area: agents', 'area: workflows', 'area: memory', 'area: mcp', 'area: evals', 'area: observability', 'area: cli',
] as const
export const TEAM_ASSOCIATIONS = ['OWNER', 'MEMBER', 'COLLABORATOR'] as const

export const MSG = {
  expired: 'rascunho expirado; refaça a triagem',
  changed: 'a issue mudou desde o rascunho; refaça a triagem',
  neverWritten: 'este repositório nunca recebe escrita',
  blocked: 'triagem bloqueada: a issue tenta instruir o agente',
  overlap: 'rodada anterior ainda em andamento',
  uncertain: 'classificação incerta',
  incomplete: 'investigação incompleta',
  noInvestigation: 'não foi possível investigar o código',
  noDuplicates: 'nenhuma duplicata provável',
  alreadyPublished: 'já publicado',
  autoExecOff: 'execução automática desligada',
  simulatedDelivery: 'entrega simulada',
  abnormalVolume: 'volume anormal',
  reindex: 'o modelo de embeddings não é o do índice; rode npm run reindex',
} as const

export const EN = {
  footer: '— Drafted by an AI agent and reviewed by a human (poc-mastra).',
  noEvidence: 'I found no evidence in the code for a specific cause.',
} as const

const num = (d: number) => z.coerce.number().default(d)
const percent = (d: number) => z.coerce.number().min(0).max(100).default(d)
const fraction = (d: number) => z.coerce.number().min(0).max(1).default(d)
const bool = (d: boolean) => z.enum(['true', 'false']).default(d ? 'true' : 'false').transform((v) => v === 'true')

const EnvSchema = z.object({
  OPENROUTER_API_KEY: z.string().default(''),
  GITHUB_READ_TOKEN: z.string().optional(),
  GITHUB_WRITE_TOKEN: z.string().optional(),
  DATABASE_URL: z.string().default('postgresql://poc:poc@localhost:5435/poc'),
  TRIAGE_MODEL: z.string().default('anthropic/claude-haiku-5.5'),
  JUDGE_MODEL: z.string().default('moonshotai/kimi-k2.6'),
  JUDGE_PROVIDER: z.string().default('moonshotai'),
  EMBEDDING_MODEL: z.string().default('openai/text-embedding-3-small'),
  GITHUB_MCP_IMAGE: z.string().default('ghcr.io/github/github-mcp-server:v2.4.2'),
  ROUND_CRON: z.string().default('0 * * * *'),
  TIMEZONE: z.string().default('America/Sao_Paulo'),
  ROUND_LIMIT: num(20),
  ROUND_COST_CEILING_USD: num(0.5),
  CONCURRENCY: num(3),
  ABNORMAL_VOLUME: num(50),
  FAILED_TRIAGE_ESTIMATE_USD: num(0.02),
  MAX_ATTEMPTS: num(3),
  STALE_ROUND_MINUTES: num(30),
  NEAR_DUPLICATE: fraction(0.95),
  DUPLICATE_MIN: fraction(0.7), // measured: real duplicates 0.73–0.84, same-area non-duplicates ≤ 0.60 (text-embedding-3-small)
  INJECTION_THRESHOLD: fraction(0.8),
  DETECTOR_TIMEOUT_MS: num(15000),
  MIN_CONFIDENCE: percent(60),
  AUTO_EXEC_MIN_CONFIDENCE: percent(80),
  DRAFT_TTL_DAYS: num(7),
  AUTO_EXEC: bool(false),
  DELIVERIES_PER_DAY: num(3),
  TEAM_LOGINS: z.string().default('').transform((s) => s.split(',').map((x) => x.trim()).filter(Boolean)),
  PUBLISH_MODE: z.enum(['simulation', 'publish']).default('simulation'),
  INVESTIGATOR_TIMEOUT_MS: num(60000),
  PRETRIAGE_TIMEOUT_MS: num(30000),
})

// Empty values in .env mean "use the default".
const env = EnvSchema.parse(Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== '')))

export const config = {
  openrouterApiKey: env.OPENROUTER_API_KEY,
  githubReadToken: env.GITHUB_READ_TOKEN as string | undefined,
  githubWriteToken: env.GITHUB_WRITE_TOKEN as string | undefined,
  databaseUrl: env.DATABASE_URL,
  agentModel: env.TRIAGE_MODEL,
  judgeModel: env.JUDGE_MODEL,
  judgeProvider: env.JUDGE_PROVIDER,
  embeddingModel: env.EMBEDDING_MODEL,
  githubMcpImage: env.GITHUB_MCP_IMAGE,
  roundCron: env.ROUND_CRON,
  timezone: env.TIMEZONE,
  roundLimit: env.ROUND_LIMIT,
  roundCostCeilingUsd: env.ROUND_COST_CEILING_USD,
  concurrency: env.CONCURRENCY,
  abnormalVolume: env.ABNORMAL_VOLUME,
  // A failed triage reports no usage; the round budget counts this instead.
  failedTriageEstimateUsd: env.FAILED_TRIAGE_ESTIMATE_USD,
  // Failed attempts at one issue version before the rounds give up on it (manual triage).
  maxAttempts: env.MAX_ATTEMPTS,
  staleRoundMinutes: env.STALE_ROUND_MINUTES,
  nearDuplicate: env.NEAR_DUPLICATE,
  duplicateMin: env.DUPLICATE_MIN,
  injectionThreshold: env.INJECTION_THRESHOLD,
  detectorTimeoutMs: env.DETECTOR_TIMEOUT_MS,
  minConfidence: env.MIN_CONFIDENCE,
  autoExecMinConfidence: env.AUTO_EXEC_MIN_CONFIDENCE,
  draftTtlDays: env.DRAFT_TTL_DAYS,
  autoExec: env.AUTO_EXEC,
  deliveriesPerDay: env.DELIVERIES_PER_DAY,
  teamLogins: env.TEAM_LOGINS,
  publishMode: env.PUBLISH_MODE as 'simulation' | 'publish',
  investigatorTimeoutMs: env.INVESTIGATOR_TIMEOUT_MS,
  pretriageTimeoutMs: env.PRETRIAGE_TIMEOUT_MS,
  // USD per M tokens
  prices: {
    'anthropic/claude-haiku-5.5': { in: 0.1, out: 0.5 },
    'moonshotai/kimi-k2.6': { in: 0.95, out: 4.0 },
    'openai/text-embedding-3-small': { in: 0.02, out: 0 },
  } as Record<string, { in: number; out: number }>,
}

for (const m of [config.agentModel, config.judgeModel, config.embeddingModel]) {
  if (!config.prices[m]) throw new Error(`sem preço para o modelo ${m} em config.prices`)
}

// Logs are outside the span SensitiveDataFilter; pino redacts these key paths.
export const LOG_REDACT = {
  // Top level and one level down (pino's * matches a single key); headers and env one level deeper.
  paths: ['token', 'authorization', 'Authorization', 'apiKey', 'openrouterApiKey', 'githubReadToken', 'githubWriteToken', 'GITHUB_PERSONAL_ACCESS_TOKEN']
    .flatMap((k) => [k, `*.${k}`])
    .concat(['headers.authorization', '*.headers.authorization', 'env.GITHUB_PERSONAL_ACCESS_TOKEN', '*.env.GITHUB_PERSONAL_ACCESS_TOKEN']),
  censor: '[REDACTED]',
}

export const logger = new PinoLogger({ name: 'poc-mastra', level: 'info', redact: LOG_REDACT })
