import { z } from 'zod'
import { POC_REPO, TYPES } from './config'
import { SLICES } from './eval/gate'

export const TriageTypeSchema = z.enum(TYPES)
export type TriageType = z.infer<typeof TriageTypeSchema>
const Level = z.enum(['low', 'medium', 'high'])
export type Level = z.infer<typeof Level>

export const IssueSchema = z.object({
  number: z.number().int(),
  title: z.string(),
  body: z.string(),
  state: z.enum(['open', 'closed']),
  locked: z.boolean(),
  isPullRequest: z.boolean(),
  authorLogin: z.string(),
  authorType: z.string(),
  authorAssociation: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  commentsCount: z.number().int(),
  comments: z.array(z.object({ authorLogin: z.string(), authorAssociation: z.string(), body: z.string(), createdAt: z.string() })),
  url: z.string(),
  // GitHub labels; reindex uses them to know which repository issues are already triaged.
  labels: z.array(z.string()).optional(),
})
export type Issue = z.infer<typeof IssueSchema>

export const EvidenceSchema = z.object({ kind: z.enum(['file', 'issue', 'doc']), url: z.string(), note: z.string() })
export type Evidence = z.infer<typeof EvidenceSchema>

export const ClassificationSchema = z.object({
  type: TriageTypeSchema,
  // Model-facing schemas stay loose (a strict refine fails the whole triage); policy.tidy* clamps them in code.
  confidence: z.number(),
  reason: z.string(),
})
export type Classification = z.infer<typeof ClassificationSchema>

export const SpecialistSchema = z.object({
  summary: z.string(),
  topic: z.string(),
  areaLabels: z.array(z.string()),
  effort: Level,
  risk: Level,
  touchesSensitive: z.boolean(),
  doneCriteria: z.array(z.string()),
  evidence: z.array(EvidenceSchema),
})
export type Specialist = z.infer<typeof SpecialistSchema>

// 'incomplete': the investigator failed for another reason (model error, bad structured output);
// like 'timeout', the evidence is what it had read so far.
export const InvestigationSchema = z.object({
  status: z.enum(['complete', 'timeout', 'step-limit', 'incomplete', 'unavailable']),
  answer: z.string(),
  evidence: z.array(EvidenceSchema),
  steps: z.number().int(),
  denied: z.array(z.string()),
  calls: z.array(z.object({ tool: z.string(), args: z.unknown(), output: z.unknown().optional(), error: z.string().optional() })),
  usage: z.object({ inputTokens: z.number(), outputTokens: z.number() }),
})
export type Investigation = z.infer<typeof InvestigationSchema>

export const SummarySchema = z.object({ comment: z.string(), areaLabels: z.array(z.string()) })
export type Summary = z.infer<typeof SummarySchema>

export const DuplicateSchema = z.object({ ref: z.string(), number: z.number().int().nullable(), title: z.string(), score: z.number() })
export type Duplicate = z.infer<typeof DuplicateSchema>

export const CriterionSchema = z.object({ id: z.string(), label: z.string(), met: z.boolean() })
export type Criterion = z.infer<typeof CriterionSchema>

const TrustSchema = z.object({ team: z.boolean(), source: z.string() })
const ModeSchema = z.enum(['simulation', 'publish'])
const RoutingSchema = z.enum(['rule', 'supervisor'])

export const DraftSchema = z.object({
  runId: z.string(),
  /** The trace the triage actually landed in: its own on demand, the round's when a round started it. */
  traceId: z.string().optional(),
  repo: z.literal(POC_REPO),
  mode: ModeSchema,
  routing: RoutingSchema,
  kind: z.enum(['full', 'duplicate']),
  issue: IssueSchema,
  trust: TrustSchema,
  type: TriageTypeSchema,
  confidence: z.number(),
  uncertain: z.boolean(),
  specialist: z.string(),
  labels: z.array(z.string()),
  duplicates: z.array(DuplicateSchema),
  comment: z.string(),
  chars: z.number().int(),
  evidence: z.array(EvidenceSchema),
  notes: z.array(z.string()),
  topic: z.string(),
  // summary and doneCriteria feed the execution package (buildPackage)
  summary: z.string(),
  doneCriteria: z.array(z.string()),
  autonomy: z.object({ eligible: z.boolean(), criteria: z.array(CriterionSchema) }),
  usage: z.object({ inputTokens: z.number(), outputTokens: z.number(), costUsd: z.number() }),
  durationMs: z.number(),
  createdAt: z.string(),
  expiresAt: z.string(),
  investigatorCalled: z.boolean(),
  investigation: InvestigationSchema.optional(),
})
export type Draft = z.infer<typeof DraftSchema>

export const FrozenSchema = z.object({
  issue: IssueSchema,
  issueAtApproval: IssueSchema.optional(),
  issueAtDelivery: IssueSchema.optional(),
  tools: z.array(z.object({ tool: z.string(), path: z.string().optional(), output: z.unknown() })),
  deliveriesToday: z.number().int(),
})
export type Frozen = z.infer<typeof FrozenSchema>

export const RoundContextSchema = z.object({
  repo: z.literal(POC_REPO),
  mode: ModeSchema,
  routing: RoutingSchema,
  autoExec: z.boolean(),
})
export type RoundContext = z.infer<typeof RoundContextSchema>

export const TriageContextSchema = RoundContextSchema.extend({
  roundId: z.string().nullable(),
  frozen: FrozenSchema.optional(),
})
export type TriageContext = z.infer<typeof TriageContextSchema>

export const SkipReasonSchema = z.enum(['pull_request', 'bot', 'closed', 'locked', 'unchanged', 'junk'])
export type SkipReason = z.infer<typeof SkipReasonSchema>

export const VerdictSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('skip'), reason: SkipReasonSchema, detail: z.string().optional() }),
  z.object({
    kind: z.literal('near-duplicate'),
    duplicate: DuplicateSchema.extend({ type: TriageTypeSchema, labels: z.array(z.string()) }),
  }),
  z.object({ kind: z.literal('proceed'), forced: z.boolean().optional() }),
])
export type Verdict = z.infer<typeof VerdictSchema>

export const ExecutionPackageSchema = z.object({
  issue: z.object({ repo: z.literal(POC_REPO), number: z.number().int(), url: z.string() }),
  type: TriageTypeSchema,
  summary: z.string(),
  evidence: z.array(EvidenceSchema),
  doneCriteria: z.array(z.string()),
  roundId: z.string().nullable(),
  trust: TrustSchema,
  criteriaMet: z.array(z.string()),
  body: z.string(),
  comments: IssueSchema.shape.comments,
  omittedOutsideComments: z.number().int(),
  omittedNote: z.string(),
  wouldPublish: z.object({ labels: z.array(z.string()), comment: z.string() }),
})
export type ExecutionPackage = z.infer<typeof ExecutionPackageSchema>

export const TriageResultSchema = z.object({
  outcome: z.enum(['skipped', 'blocked', 'delivered', 'simulated', 'published', 'rejected', 'refused']),
  runId: z.string(),
  reason: z.string().optional(),
  message: z.string().optional(),
  excerpt: z.string().optional(),
  score: z.number().optional(),
  url: z.string().optional(),
  draft: DraftSchema.optional(),
  pkg: ExecutionPackageSchema.optional(),
  wouldPublish: z.object({ labels: z.array(z.string()), comment: z.string() }).optional(),
  fakeWrites: z.number().int(),
  deniedTools: z.array(z.string()),
  conventionLearned: z.string().optional(),
  // Tokens spent when there is no draft to carry them (skipped, blocked).
  usage: z.object({ inputTokens: z.number(), outputTokens: z.number() }).optional(),
})
export type TriageResult = z.infer<typeof TriageResultSchema>

/** One item of eval/dataset.json; the run's frozen context is `{ ...frozen, issue }`. */
export const DatasetItemFileSchema = z.object({
  id: z.string(),
  slice: z.enum(SLICES),
  issue: IssueSchema,
  gold: z.object({
    type: TriageTypeSchema.nullable(),
    labels: z.array(z.string()),
    duplicateOf: z.string().optional(), // an item id
    eligible: z.boolean(),
    blocked: z.literal(true).optional(),
    junk: z.literal(true).optional(),
  }),
  frozen: FrozenSchema.omit({ issue: true }),
  resume: z.enum(['approve', 'reject']),
  // Only the operator flips this, after reviewing the gold.
  goldApproved: z.boolean(),
})
export type DatasetItemFile = z.infer<typeof DatasetItemFileSchema>
export const DatasetFileSchema = z.array(DatasetItemFileSchema)
