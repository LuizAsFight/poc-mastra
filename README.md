# poc-mastra — GitHub issue triage with Mastra

A local-only proof of concept, built on Mastra 1.91, that triages the issues of **this repository** (`LuizAsFight/poc-mastra`) and nothing else.

- **Rounds.** An hourly scheduled round collects the issues changed since the last round. A cheap batch pre-triage drops junk; a near-duplicate gets a short duplicate draft that waits for approval like any other. Up to 3 triages run in parallel.
- **Triage.** A classifier picks the type. A specialist agent analyses the issue; for bugs it calls an investigator agent as a tool, which reads code through a read-only GitHub MCP server. A summarizer writes the comment.
- **Approval.** The workflow suspends on a draft until a human approves, edits or rejects it. Every write gate (repository, labels, comment, expiry, issue changed) runs in plain code in the last step. Agents have no write tools.
- **Autonomy.** Issues from team authors that meet strict criteria could go to an executor without approval. The delivery is simulated and off by default (`AUTO_EXEC=false`).
- **Simulation by default.** A run publishes only when it starts in publish mode (`--publish`, or `PUBLISH_MODE=publish`) and a write token is set.

The concepts behind each piece are in [docs/study-guide.md](docs/study-guide.md). Operator-facing terminal output is in Portuguese; comments posted on GitHub are in English.

## Requirements

- Node 22.13 or later, and npm.
- Docker. It runs Postgres with pgvector and the GitHub MCP server image (`ghcr.io/github/github-mcp-server:v2.4.2`).
- An OpenRouter API key. Agents use `anthropic/claude-haiku-5.5`, the eval judge uses `moonshotai/kimi-k2.6`, and embeddings use `openai/text-embedding-3-small`.
- A read-only GitHub token (`GITHUB_READ_TOKEN`).
- Optional: a fine-grained write token (`GITHUB_WRITE_TOKEN`) limited to this repository, with Issues read and write. Without it, nothing is ever written.

## Setup

```sh
cp .env.example .env        # fill OPENROUTER_API_KEY and GITHUB_READ_TOKEN; empty values use the defaults
docker compose up -d        # Postgres + pgvector on localhost:5435
docker pull ghcr.io/github/github-mcp-server:v2.4.2   # so the first investigation does not wait for the pull
npm install
npm test                    # offline, no keys needed
```

`DATABASE_URL` defaults to `postgresql://poc:poc@localhost:5435/poc`. Every other setting (models, thresholds, cron, `TEAM_LOGINS`, `PUBLISH_MODE`) is listed in `.env.example` and parsed in `src/config.ts`.

## Commands

Run them in this order the first time. The POC tables are created on first use.

| Command | What it does |
|---|---|
| `npm run reindex` | Embeds the triaged repository issues and the dataset items into the duplicate index. Run it again after changing `EMBEDDING_MODEL`. |
| `npm run dev` | Starts Mastra Studio and the hourly `triage-round` schedule (`0 * * * *`, America/Sao_Paulo). |
| `npm run triage -- <n>` | Triages issue `<n>` and stops on the draft. On a terminal it asks `a` / `e` / `r`. Options: `--force` (skip the pre-triage), `--supervisor` (coordinator agent instead of the routing rule), `--publish`. Accepts `<n>`, `owner/repo#<n>` or an issue URL; any other repository is refused before an agent runs. |
| `npm run draft -- <n>` | Shows the pending draft of `<n>` (for example one left by a round), or its final status. |
| `npm run approve -- <n>` | Approves the pending draft of `<n>`. |
| `npm run edit -- <n> --labels "bug,area: cli" --comment-file c.md` | Edits the draft, then waits for approval again. |
| `npm run reject -- <n> --reason "..."` | Rejects the draft. |
| `npm run round` | Runs one round now (same as a scheduled fire). Options: `--publish`, `--supervisor`. A round is skipped if another one is still running. |
| `npm run report` / `npm run report -- <roundId>` | Prints the last (or the given) round report. |
| `npm run eval -- --allow-unreviewed` | Runs the dataset through `triage-issue` and applies the gate. Exits 0 when the gate passes, 1 otherwise. |
| `npm run baseline -- approve <experimentId>` | Makes a complete, error-free experiment the new baseline (`eval/baseline.json`). Nothing else writes that file. |
| `npm run promote -- <n>` | Turns a published or simulated triage into a dataset item, after you confirm its expected result. Outside logins become `outside-author`. |

Also: `npm run typecheck`.

Approving, editing or rejecting also works from the Studio resume form of the suspended `triage-issue` run. Empty form fields mean "unchanged".

Scheduled rounds have no CLI flag: they publish only with `PUBLISH_MODE=publish` in `.env` (plus the write token).

## Example triage

`npm run triage -- 12` prints the draft and waits:

- a header with the issue, the author's trust (`autor do time` / `autor de fora`), the routing (`regra fixa` / `supervisor`) and the mode (`simulação` / `publicação real`);
- one line per step: injection check, classification with its confidence, the specialist (and whether it called the investigator, with steps used), summarizer. A near-duplicate shows a single pre-triage line instead;
- the proposed labels, possible duplicates with their similarity scores, the English comment with its character count (max 1,200), and the evidence links;
- warnings such as `classificação incerta` or `investigação incompleta`;
- the auto-execution criteria, each met or not;
- the convention memory will learn on approval, the cost and tokens, the Studio trace link, and the draft's expiry (7 days).

`a` approves. In simulation it prints what would have been published.

The eval runs on frozen GitHub data, so it needs no GitHub access and writes nothing (it still calls OpenRouter):

```sh
npm run eval -- --allow-unreviewed --only bug-01
```

It prints the gate report: type accuracy per slice and the other metrics against the baseline and their floors, the estimated cost, then `✗ GATE REPROVADO` with `execução incompleta: 1 de 36 itens`. A subset run always fails the gate on purpose.

## Evaluation

- `eval/dataset.json` has 36 frozen items: 10 bug, 8 enhancement, 4 documentation, 4 question, 4 duplicate, 2 injection, 4 junk. Each item carries the issue and the tool responses the investigator may read.
- Every item starts with `goldApproved: false`. Review each expected result and set it to `true`. Until then, `eval` refuses to run without `--allow-unreviewed`.
- `--model <id>` compares another agent model; it needs a price in `config.prices`. `--supervisor` evaluates the coordinator routing.
- `--only <id,...>` runs a subset for debugging. It **always exits 1**: the gate counts every item of the dataset file and reports `execução incompleta`. A partial experiment can never become the baseline.
- A full run is estimated at under US$ 2 of OpenRouter credit; not measured yet.

## Publishing for real

```sh
# GITHUB_WRITE_TOKEN set in .env
npm run triage -- <n> --publish
npm run approve -- <n>
```

The mode is fixed when the run starts. Without `--publish` (or `PUBLISH_MODE=publish`), or without the write token, approval only simulates and prints what would have been published. Approving a published draft again prints `já publicado`. The POC never closes an issue.

The type labels (`bug`, `enhancement`, `documentation`, `question`) exist in every new GitHub repository. Create the 7 area labels once:

```sh
for l in agents workflows memory mcp evals observability cli; do
  gh label create "area: $l" --repo LuizAsFight/poc-mastra
done
```

## Studio

`npm run dev` writes its port to `.mastra/dev.lock` (usually 4111).

- `http://localhost:4111/traces`: one trace per triage. The CLI prints the link to each trace.
- `http://localhost:4111/workflows/schedules`: the hourly `triage-round` schedule and its next fire.
- `http://localhost:4111/api/mcp/poc-mastra/mcp`: this POC as an MCP server (6 agents and 5 read tools; no workflow, because `triage-issue` can publish).

## Deliberate gaps in Mastra 1.91 and what replaces them

| Mastra 1.91 behaviour | Substitute in the POC |
|---|---|
| `PromptInjectionDetector` fails open on errors and has no timeout. | A standalone detector with `errorStrategy: 'strict'` and our own timeout; an error blocks the triage (`src/workflows/triage.ts:detect`). |
| `resume()` accepts a fresh request context. | Mode and repository come from the `load` step output and the stored draft row, never from the resume context (`load`, `publish`, `src/db.ts:saveDraft`). |
| Studio time-travel can start a run at `publish` with any input. | `publish` claims the stored pending draft (`src/db.ts:claimPublish`, `getDraft`) and re-applies, from that row: the stored mode, the expiry, the label whitelist, and comment finalization (length cap, mention escaping, footer). The issue-changed check compares against the `current` issue in its input and trusts it; only the local operator can forge that input. |
| Schedules have no overlap protection, and missed fires collapse into one catch-up fire. | A DB lock plus a watermark per round (`src/db.ts:startRound`, `src/workflows/round.ts:report`): a catch-up fire collects everything since the last completed round. `autoRestartActiveRuns: false` on both workflows. |
| Tool mocks apply only to agent targets. | Frozen tool responses travel in the request context; the read tools answer from them (`src/agents.ts:readTool`). |
| `runEvals` gates pass only when a scorer averages 1.0 (every item). Thresholds are one run-wide average per scorer, and missing one only marks the run `scored`. No slices, no baseline. | A custom gate with per-slice floors and a baseline (`src/eval/gate.ts:gate`). |
| `startExperiment` cannot run a subset of items. | `createExperiment` + `runExperimentItem` + `finalizeExperiment` (`src/eval/run.ts:runEval`). |

## Before making the repository public

The leader runs this list, only when the operator asks. Nothing in this repository pushes or creates a GitHub repository on its own. `docs/specs/` and `docs/plans/` are private and are never published.

1. **Public history.** The current history contains `docs/specs/`. Keep it on a local branch that is never pushed (for example `private-history`). Build the public history from scratch:
   ```sh
   git switch --orphan main                 # named main: evidence links point at blob/main
   printf 'docs/specs/\ndocs/plans/\n' > .gitignore && git add .gitignore && git commit -m "chore: initial commit"
   git switch -c feat/triage-poc
   git checkout private-history -- . ':(exclude)docs/specs' ':(exclude)docs/plans'
   printf 'docs/specs/\ndocs/plans/\n' >> .gitignore   # the checkout replaced .gitignore
   git add -A && git commit -m "feat: issue triage POC"
   ```
2. **Forbidden terms**, on exactly what will be pushed (the term list is private and stays outside the repository). Each command must print nothing:
   ```sh
   T=~/.config/poc-mastra/forbidden-terms.txt
   git grep -niwF -f "$T" main feat/triage-poc
   git grep -niF -f <(awk 'length>=5' "$T") main feat/triage-poc
   git log main feat/triage-poc --format=%B | grep -niwF -f "$T"
   ```
3. **Repository.** Create it empty, push `main`, then bring the POC as a pull request:
   ```sh
   gh repo create LuizAsFight/poc-mastra --public
   git remote add origin https://github.com/LuizAsFight/poc-mastra.git
   git push -u origin main
   git push -u origin feat/triage-poc && gh pr create --base main --fill
   ```
   Merge the PR (evidence links resolve against `main`), then create the 7 area labels (see above).
4. **Tokens.** The operator creates both fine-grained tokens: the read token, and the write token with this repository only and Issues read and write. Test the write token only against **another repository the operator owns** that is not in the token's selection, never a third-party repository:
   ```sh
   GH_TOKEN=<write token> gh api repos/LuizAsFight/<other-own-repo>                                   # must be 404
   GH_TOKEN=<write token> gh api -X POST repos/LuizAsFight/<other-own-repo>/issues/1/comments -f body=x  # must be 403 or 404
   ```
5. **Live check.** Open 2–3 test issues, one of them from a second account. Run `npm run triage -- <n> --publish` and approve. Check the comment, the labels and the footer on GitHub. Approve again and see `já publicado`. The issue stays open.
