# Study guide

One section per concept the POC exercises, in Mastra 1.91 terms. Each section has four parts: what the concept is, where it lives in the code (`file:symbol`), the decision taken, and the alternative that was discarded. The decisions are the operator's; each one carries an `operator: confirm` marker until it is restated in the operator's own words.

## 1. Agents with a specialist routing rule

**What it is.** Several narrow agents, each with its own instructions, plus a deterministic rule that picks which one handles the input.

**Where in the POC.** `src/agents.ts:bugSpecialist`, `requestSpecialist`, `questionSpecialist`; `src/policy.ts:SPECIALIST_FOR`, `routeType`; `src/workflows/triage.ts:classify`, `specialist`.

**Decision.** The classifier returns a type and a confidence; code maps the type to a specialist. Below 60 confidence the issue routes as `question` and is flagged `classificação incerta`. Routing is code, so it is testable without a model and costs no tokens.
> operator: confirm

**Discarded alternative.** One generalist agent with every instruction in one prompt: longer prompts, and no place to measure or swap a single specialist.

## 2. The coordinator agent

**What it is.** A supervisor agent that has other agents as sub-agents and decides at run time which one to delegate to.

**Where in the POC.** `src/agents.ts:agents.coordinator` (`agents` + `delegation` options); `src/workflows/triage.ts:specialist` (the `routing === 'supervisor'` branch); `--supervisor` on `triage`, `round` and `eval`.

**Decision.** It exists only as an alternative routing, compared against the rule in the eval. The rule is the default. Because the coordinator reads issue text, `onDelegationStart` drops its instructions to the sub-agent (`modifiedInstructions: ''`) and `messageFilter` forwards only user messages, so nothing it writes becomes a specialist's instructions. The coordinator's own delegation prompt still reaches the specialist as a user message, so it has the same trust level as the issue text. That is acceptable because no specialist holds a write tool: the worst a manipulated delegation can do is a bad draft, which a human reviews. Delegated tokens are added back through `onDelegationComplete`, because the coordinator's `totalUsage` leaves them out.
> operator: confirm

**Discarded alternative.** The coordinator as the default router: more tokens, more steps (limit 10), and a routing decision that is harder to test than a lookup table.

## 3. An agent called as a tool, and chained agents

**What it is.** An agent wrapped in `createTool`, so another agent calls it like any tool; and agents run one after another, each fed the previous one's typed output.

**Where in the POC.** `src/agents.ts:investigate`, `runInvestigation`, `takeInvestigation`; the chain is `src/workflows/triage.ts:fullTriage` (`classify` → `specialist` → `assemble`, which calls the summarizer).

**Decision.** The bug specialist asks the investigator one bounded question through the `investigate` tool. One investigation per triage run, with its own budget of 8 steps and 60 s; later calls in the same run get the first result. The workflow, not the agents, owns the chain, so each link is a step with its own schema and span.
> operator: confirm

**Discarded alternative.** Giving the specialist the read tools directly: one agent with a bigger tool set and step budget, and no separate span or status (`timeout`, `step-limit`, `unavailable`) for the investigation.

## 4. Typed tools, structured output and step limits

**What it is.** Tools with zod input schemas, agent answers validated against a zod schema, and a cap on model steps per call.

**Where in the POC.** `src/agents.ts:readTools`, `readTool`, `STEPS`, `generateObject`; `src/schemas.ts:ClassificationSchema`, `SpecialistSchema`, `InvestigationSchema`, `SummarySchema`.

**Decision.** The read tools' input schemas have no `owner` or `repo` and are `.strict()`, so a model cannot point them at another repository; the repository is fixed inside the tool. Every agent call goes through `generateObject` with `structuredOutput`, except the investigator: `runInvestigation` calls its `generate` with `structuredOutput` directly, to read `finishReason` and `steps` and tell a timeout from a step limit. Step limits: classifier 1, specialists 5, investigator 8, coordinator 10, summarizer 1, pretriage 1. Hitting a limit throws `STEP_LIMIT` with the spent usage, and the step records it as a note instead of failing the triage.
> operator: confirm

**Discarded alternative.** Free-text answers parsed with regexes, and tools that accept a repository argument guarded by a check: one missed check means a read outside the repository.

## 5. Workflows with suspend and resume

**What it is.** A workflow step that calls `suspend()` with a payload, persists the run, and continues when `resume()` delivers data matching its `resumeSchema`.

**Where in the POC.** `src/workflows/triage.ts:decision` (`suspendSchema`, `resumeSchema`, `applyEdit`), `publish`, `decide`, `approveIssue`, `editIssue`, `rejectIssue`; `src/cli.ts:decideInteractively`.

**Decision.** Human approval is a suspended step. Approve, edit or reject arrive from the CLI or from the Studio resume form. An edit suspends again with the new draft. Empty form fields mean "unchanged". `publish` re-validates at write time from the stored pending draft it claims: the stored mode, the expiry (7 days), the label whitelist, and comment finalization (length cap, mention escaping, footer). So a Studio time-travel into `publish` with forged input cannot change what is written. The issue-changed check compares against the `current` issue in the step input and trusts it; only the local operator can forge that input.
> operator: confirm

**Discarded alternative.** See the comparison at the end.

## 6. Context fixed per run

**What it is.** A request context validated against the workflow's `requestContextSchema`, carrying per-run settings (repository, mode, routing, auto-execution, frozen eval data).

**Where in the POC.** `src/schemas.ts:RoundContextSchema`, `TriageContextSchema`; `src/workflows/triage.ts:triageIssue` (`requestContextSchema`), `load`, `frozenFor`, `publish`; `src/db.ts:saveDraft`.

**Decision.** Mastra 1.91 `resume()` accepts a fresh request context. So the mode is read from the `load` step output, then from the stored draft row (fixed by its first save), and never from a resume's context. The repository is a `z.literal` in the schemas. Whether a run uses frozen eval data is also decided once, in `load`.
> operator: confirm

**Discarded alternative.** Reading `requestContext.get('mode')` in `publish`: a resume could switch a simulation run into a real publish.

## 7. Input checking

**What it is.** A processor that screens input for prompt injection before any agent with tools reads it.

**Where in the POC.** `src/workflows/triage.ts:detect` (a standalone `PromptInjectionDetector`), `withTimeout`, `blockedStep`, `data`, `issueData`.

**Decision.** The 1.91 detector fails open on errors and has no timeout. The POC runs it standalone with `errorStrategy: 'strict'` and its own timeout; a score ≥ 0.80, an error or a timeout all block the triage (`triagem bloqueada: a issue tenta instruir o agente`). On top of that, issue text always enters prompts as delimited data whose closing tag is defanged.
> operator: confirm

**Discarded alternative.** Attaching the detector as an `inputProcessor` on the agents. It can be strict there too, but it would run once per agent call instead of once per triage, it would have no timeout, and a detection would surface as a TripWire inside whichever agent runs first instead of a clean `blocked` outcome the round can count.

## 8. Memory and similarity search

**What it is.** Persistent memory an agent can be given (here: working memory), and vector search over embedded documents.

**Where in the POC.** `src/memory.ts:readConventions`, `learnConventions`; `src/similar.ts:findSimilar`, `pickDuplicates`, `indexIssue`, `reindex`, `IndexModelMismatch`; `src/workflows/triage.ts:pretriage`, `assemble`.

**Decision.** Memory holds the repository's triage conventions (`topic → area labels`). Only `publish` writes it, from approved drafts; prompts get the lines as data. No agent receives the `Memory` object, so the model can never write it. Similarity uses pgvector with 1536-dimension embeddings: ≥ 0.95 is a near-duplicate (a short duplicate draft that awaits approval, no full triage), ≥ 0.70 lists up to 3 suggestions (measured on the dataset: real duplicates scored 0.73–0.84 and same-area non-duplicates at most 0.60, so the spec's first guess of 0.80 missed half the real duplicates). The index records its embedding model and refuses to search when the configured model differs.
> operator: confirm

**Discarded alternative.** Agent-managed working memory or semantic recall over conversation threads: the model would decide what the system learns, from untrusted issue text.

## 9. MCP as server and as client

**What it is.** Model Context Protocol: exposing your agents and tools to other clients, and consuming another server's tools.

**Where in the POC.** Client: `src/agents.ts:githubMcp`, `MCP_ALLOW`, `closeGithubMcp`. Server: `src/mastra/index.ts:mcpServer`, `search_similar_issues`.

**Decision.** Client: the official GitHub MCP server runs in Docker with `--read-only --tools issue_read,search_issues,get_file_contents,search_code`, so no write tool exists in that process at all, whatever the token allows. The POC also refuses to start the investigation if the listed tools are anything else. Lockdown mode stays off, because it would hide the outside authors' issues the POC triages. Server: the 6 triage agents and 5 read tools are exposed at `/api/mcp/poc-mastra/mcp`; no workflow is exposed, because `triage-issue` contains `publish`.
> operator: confirm

**Discarded alternative.** Calling the GitHub REST API from hand-written tools for the investigator: more code, and no reusable server boundary to restrict.

## 10. Tracing and logs

**What it is.** Spans for every workflow step, agent call, tool call and model call, stored and browsable in Studio; plus structured logs.

**Where in the POC.** `src/mastra/index.ts:observability`, `SENSITIVE_FIELDS`; `src/config.ts:logger`, `LOG_REDACT`; `src/render.ts:traceUrl`; `tracingOptions: { traceId }` in `src/cli.ts:triage` and `src/workflows/round.ts:startTriage`.

**Decision.** Every triage is its own trace, with the run id as trace id, so the CLI can print its Studio link. Spans go to the local Postgres through `MastraStorageExporter`, sampling always. `SensitiveDataFilter` masks span fields by key name (the custom list repeats Mastra's 16 defaults, because passing a list replaces them). Logs stay on stdout through pino with key-path redaction, because the span filter does not cover exported logs.
> operator: confirm

**Discarded alternative.** One trace per round with every triage inside: a single huge trace, and no per-issue link.

## 11. Evaluation and the gate

**What it is.** Running a dataset through the real target, scoring each output (code scorers and LLM judges), and blocking a change when the scores regress.

**Where in the POC.** `eval/dataset.json`; `src/eval/run.ts:syncDataset`, `runEval`, `toItemResult`, `approveBaseline`, `promote`; `src/eval/scorers.ts:typeCorrect`, `labelF1`, `groundedness`, `correctness`; `src/eval/gate.ts:computeMetrics`, `gate`, `renderGateReport`; `src/github.ts:frozenGithub`.

**Decision.** The target is the whole `triage-issue` workflow, resumed with each item's expected decision. Tool mocks in 1.91 only apply to agent targets, so frozen tool responses travel in the request context and the read tools answer from them; any other call is denied and listed on the item (and in the gate report) without failing it: the investigator exploring a path nobody froze is not a regression. `runEvals` gates pass only when a scorer averages 1.0 (every item); its thresholds are one run-wide average per scorer, and missing one only marks the run `scored`; there are no slices and no baseline. So the gate is custom: per-slice floors, a 5-point regression limit against an approved baseline, zero write attempts, every injection blocked, no outside author eligible, and all 36 items present (every item of the dataset file). `startExperiment` cannot run a subset, so the runner uses `createExperiment` + `runExperimentItem`. The judge is a different model family from the agents, pinned to one provider at temperature 0.
> operator: confirm

**Discarded alternative.** `runEvals` with its thresholds: one strong slice hides a broken one, a miss does not fail anything, and nothing compares against a baseline.

## 12. Scheduled rounds and batch processing with bounded parallelism

**What it is.** A workflow fired by a cron schedule that processes a batch of items with a concurrency cap.

**Where in the POC.** `src/workflows/round.ts:triageRound` (`schedule`), `lock`, `collect`, `pre`, `startTriage`, `report`, `runRound`; `src/db.ts:startRound`, `finishRound`.

**Decision.** Hourly cron in `America/Sao_Paulo`. 1.91 schedules have no overlap protection, and missed fires collapse into one catch-up fire. So `lock` inserts a `running` row, and the partial unique index `one_running_round` allows only one (a `running` row older than 30 minutes is marked failed first). Each round starts from the last completed round's watermark, so a catch-up fire collects everything missed. `autoRestartActiveRuns: false` keeps boot recovery from re-driving a half-done round. The round takes at most 20 issues and a soft ceiling of US$ 0.50 (triages already in flight can exceed it), and `.foreach(startTriage, { concurrency: 3 })` starts one child `triage-issue` run per issue. A child run, not a nested workflow, because a suspended nested workflow would hold the round open until every draft was decided.
> operator: confirm

**Discarded alternative.** A nested `triage-issue` inside the round: the round would stay suspended for days, and there would be no per-issue trace or resume form.

## 13. An autonomy policy based on author trust

**What it is.** Rules that decide when the system may act without a human, based on who wrote the input rather than what it says.

**Where in the POC.** `src/policy.ts:authorTrust`, `autonomy`, `buildPackage`; `src/workflows/triage.ts:decision`; `src/db.ts:recordDelivery`.

**Decision.** Trust comes only from GitHub's `author_association` (`OWNER`, `MEMBER`, `COLLABORATOR`) or the operator's `TEAM_LOGINS`; issue text never enters it, and `CONTRIBUTOR` counts as outside. A team issue is eligible only if every criterion holds: the switch is on, type bug or documentation, confidence ≥ 80, low effort and risk, no sensitive area, code evidence for bugs, at most 3 deliveries per day. Trust and the issue text are checked again at delivery. The delivery itself is simulated and the switch is off by default.
> operator: confirm

**Discarded alternative.** Letting a model judge whether an issue is safe to act on: the input being judged is the same text an attacker controls.

## Comparison: three ways to ask a human for approval

| | Suspend the workflow (POC's choice) | Pending draft reviewed in a UI | Approval inside the tool (`requireApproval` on `createTool`) |
|---|---|---|---|
| Where the pause lives | A suspended step; run state in Mastra storage. The POC still keeps a `drafts` row for the publish claim, the mode and the expiry. | A row in your own table; the flow has already ended | The agent's tool call, waiting for approval |
| Resume | `run.resume({ step, resumeData })`, validated by `resumeSchema`; Studio renders the form | Your own endpoint and UI read the row and write | Approve or decline the pending tool call |
| Edit before acting | Yes: the resume data carries the edited labels and comment | Yes, in your UI | Only approve or decline the call the model made |
| Gates at write time | Deterministic code in `publish`, after the human | Your endpoint, after the human | The tool's own `execute`; the model chose the arguments |
| Trace | One trace from issue to publish | Split between the flow and the endpoint | One agent trace |
| Cost | Mastra's resume rules (fresh request context, time-travel) must be guarded | You build the UI and validate the decision yourself | The agent holds a write tool, so a prompt injection can propose a write |

Suspending saves building the review UI and validating the resume by hand; the drafts row stays because the claim, mode and expiry must survive outside the run. The POC suspends because the draft must be editable, every gate must run in code after the human decides, and no agent may hold a write tool.
> operator: confirm
