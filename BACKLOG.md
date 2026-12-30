# Backlog

Ideas outside the scope of the stage in progress. Keep entries short: the idea, why, and the stage where it came up.

## From stage 1

- Express chains `app.route('/x').get(h).post(h)` are not recognized as routes yet. (Stage 1)
- Joining prefixes when a router is mounted from another file (`app.use('/api', ordersRouter)`, `register_blueprint(url_prefix=...)`): needs links between files, left for stage 2. (Stage 1)
- Flask class-based views (`MethodView`, `add_url_rule`) are not recognized as routes yet. (Stage 1; NestJS and Django were done in round 8)
- `namespace` / `declare module` in TS: functions inside them are not extracted yet. (Stage 1)
- Route paths that are variables or regexes (`router.get(PATHS.x, h)`, `/^\/x/`) are skipped. (Stage 1)

## From stage 2

- JS ORMs other than Prisma (TypeORM, Sequelize, Drizzle, Knex, Mongoose): table access not recognized yet. (Stage 2)
- `session.add(obj)` when obj is a variable (not `Model(...)` right there): the table is unknown. (Stage 2)
- Linking tests to routes through the path (`request(app).post('/api/orders')`): needs router mount prefixes first. (Stage 2)
- Workspace packages in a monorepo (`import x from '@acme/ui'` pointing at packages/ui) are not resolved yet. (Stage 2)
- Django/SQLAlchemy models inheriting through a base class in the repo (class X(BaseModel) where BaseModel is models.Model) are not recognized as tables yet. (Stage 2)

## From stage 3

- A minimap in the corner. (The breadcrumb path for the selected box was added in 0.1.5.)
- Edge bundling when a node has hundreds of callers; each line is drawn separately today.
- A layout that keeps old positions when files are added or removed (changing files can shift neighboring boxes slightly).
- Watching nested `.gitignore` changes immediately (today a rescan happens only when a `.gitignore` is saved in VS Code or when files are created or deleted).
- Automated tests in a real Extension Host (@vscode/test-electron): needs a VS Code download; today a smoke test with a fake vscode module is used.

## From stage 4

- Fuzzy search (typos such as "oderService"): only substring matches today.
- Highlight every result on the map while typing (today the map only flies to the selected result).
- Learn from the user's choices: results picked often move up.
- HTTP method words ("post", "get") in translations can wrongly match routes; "post" was removed from "bài viết", keep watching on real projects.

## From stage 5

- Extract several items at once (select several boxes on the map, extract once).
- Token estimates from each model's real tokenizer (today characters / 4, clearly labeled as an estimate).
- An option to redact strings that look like secrets instead of only warning.
- Include the types and interfaces the code uses (today only calls/handles/uses edges are followed).

## From stage 6

- The "past bug test" (section 3 of the plan) needs the project's real bug history: the user runs it and records how many were caught or missed.
- Compare with a branch other than HEAD (for example `main`) to review a whole PR.
- Follow calls through events, queues and DI by each framework's conventions (NestJS providers, Celery tasks...).
- An MCP server for AI agents (call search/extract/impact/changes directly instead of through the CLI): needs the MCP SDK dependency.

## From stage 7

- Choose a license for the project itself (was `UNLICENSED`, packaged with `--skip-license`; now AGPL-3.0).
- An icon for the extension. (Done.)
- Large repositories: on django (2988 files, 44,733 nodes, 75,758 edges) the scan takes 11.2 s, RSS 436 MB, and the graph message sent to the webview is about 44 MB. Send a compressed or trimmed graph (drop unused fields, send only nodes at the current zoom level) or split it by folder.
- Not yet tried in a real Extension Host (only the packaged build with a `vscode` stub): install the .vsix into VS Code and test by hand, especially the webview with a large graph.

## From the agent skill work

- An MCP server wrapping search/extract/impact/changes so agents can call them as tools, keeping the index in memory between calls (needs the `@modelcontextprotocol/sdk` dependency).

## From the trial on a real repository (Gymini, 4,239 files)

- Methods called through an exported instance (`export const authService = new AuthService()` then `authService.changePassword()` in another file) are not linked yet, even with static imports. Object literals (`export const authService = { changePassword() {} }`) are linked.
- Matching doc comments against multi-word translations: "mỗi ngày" -> `perday` does not match "per day" in a comment.
- The TypeScript grammar may still report errors on forms not seen yet; the patch in `parse/tsWorkarounds.ts` handles only the 3 forms seen so far. When a newer grammar ships in @vscode/tree-sitter-wasm, try removing the patch.
- Let the CLI take a project dictionary (the `codemap.dictionary` setting exists only in the extension).

## From round 10 (microservices)

- Kafka consumers written in code (kafkajs `consumer.subscribe({ topic })` + `consumer.run`, Python `KafkaConsumer('topic')`) are not entry points `KAFKA topic` yet; only Kafka triggers from serverless.yml/SAM are.
- URLs built from constants in another file (`const API = '/api'` imported) are not substituted; the prefix is treated as unknown and only the tail is compared.

## From rounds 11–12 (new languages)

- Swift: Core Data (`NSManagedObject`, `NSFetchRequest`) and Fluent migrations (`database.schema("x")`) are not read; macro declarations (`macro X() = #externalMacro`) and some rare Swift 6.2 syntax still cause local grammar errors; Vapor routes built from runtime data cannot be seen. Grammar 0.7.1: try a newer one when available.
- Kotlin: Spring WebFlux functional routes (`router { GET("/x", h::get) }`, `coRouter`) and Ktor type-safe routing (`get<Articles> { }`) are not routes yet.
- Dart: Serverpod endpoints (`class XEndpoint extends Endpoint`) are not entry points yet; Dart 3.8 syntax (`?x` in collections) causes local grammar errors.
- C++: field types declared in a header are missing when the method is defined in a `.cpp` file (`A::f`), so calls through fields are only inferred. Fields of a class could be merged from headers `#include`d at the resolver step.

## From release preparation

- A few Vietnamese strings remain in index data, not translated yet: inferred table descriptions (`resolver.ts`: "Bảng mặc định theo DbSet", "Collection/bảng ... nhận theo nơi dùng") and internal tree-sitter errors.
- Ideas for a paid tier or a GitHub Action (only once there are users): compare the map between two commits or branches (which flows this PR changes) and comment on the pull request; export the architecture as Markdown/Mermaid/PDF; architecture rules (for example, controllers must not call the database directly) with violation reports.

## AI agent harnesses (idea from the owner, December 2026)

Treat the parts of an AI system as nodes on the map, so that changing one prompt, tool or case shows what else it can break, and which cases are still missing.

- Nodes: prompts (prompt files and large prompt strings in code, split by section), tools (functions registered as tools, tool schemas), agents (agent definitions, graph nodes, subagents), eval cases (eval datasets, promptfoo tests, tests that call an agent).
- Edges: agent uses prompt, agent uses tool, agent hands off to agent, prompt includes prompt, prompt mentions a tool by name (inferred), eval case covers agent or prompt.
- Impact of editing a prompt section, a tool or a case: which agents, flows and eval cases depend on it, i.e. the cases to re-run. Static analysis cannot say whether the model's behavior changed; it says where to test.
- Recent changes at prompt-section level: which sections an edit touched and which cases cover them.
- Gaps, to find new cases: tools no case exercises, handoff paths with no case, prompt rules no case mentions, tool error branches with no case; an extract preset that hands this context to an AI to draft new cases (CodeMap itself still calls no AI).
- Consistency: a prompt mentions a tool or parameter that no longer exists.
- Needs: the target frameworks (for example OpenAI Agents SDK, LangGraph, CrewAI, Claude Agent SDK, Vercel AI SDK, MCP servers) and eval formats chosen with the owner; a fixture with expected.json for each.

### casemap (case tree for AI behaviour; separate package `packages/casemap`)

Steps 1, 2 and 3 are done in a first version. Step 1, harness mode: YAML case tree with inherited rubrics, `validate` (empty and thin leaves), `run` (repeats, pass threshold; providers anthropic, openai-compatible, command, replay), `diff` (cases that broke, exit 1 as a CI gate), `report` (self-contained HTML treemap). `expand` / `accept` are done too: the expander model proposes paraphrases and related leaves (one dimension changed) into a review file; only items a person marks `keep: true` are added, as `attach` files under `cases/added/`. Not done yet:

- Step 2, training: `export` is done (SFT and preference JSONL from passing/failing answers, whole held-out leaves, `diff --split` to tell learned rule vs memorised cases vs forgetting). Not done: formats for specific providers beyond OpenAI/TRL (e.g. Bedrock, Vertex); a held-out choice that follows a dimension (hold out every leaf with `vi_tri: chan`) instead of a hash; a statistic for "held-out improved" with few cases; replay samples of old leaves weighted against forgetting.
- Step 3, multi-agent: per-step rules are done (`command` returns a trace; `step:` on text/judge rules; `calls`, `notCalls`, `order`; where failing cases fail and the earliest failing step in `run` and `diff`; steps in the report; `export --step` for one agent's data). Rules on a tool's arguments are done (`calledWith`, `notCalledWith`), and count limits (`maxCalls`, `maxSteps`). Recording the trace by listening between the app and its model is done (`record:` on a command target, `casemap record`; OpenAI chat and Responses, Anthropic Messages, Ollama `/api/chat`, streamed or not). Steps the app runs itself can be posted to `/__casemap/steps`; steps carry start times and merge in time order; `settleMs` for model calls after the reply; an empty trace when no model was called; `run` names the steps rules refer to that no trace showed. Not done for `record`: cases in parallel (needs a per-case header the app passes on); listening between the app and its own services (HTTP tools) so the app needs no change; apps whose model address cannot be changed; Gemini and Bedrock formats.
- `diff` says when criteria changed between runs and marks those cases `(rules changed)`. Not done: re-grade the base run's replies with the head's rules (text and trace rules need no model), so a rule change and a system change can be told apart case by case. Not done: cost and latency per step; adapters that turn OpenTelemetry / LangSmith / OpenAI Agents traces into casemap traces; link with CodeMap's code graph (which prompt file or tool feeds which agent, so a changed file points to the steps to re-check).
- `expand` follow-ups: `try` runs proposed cases before review (done); order the proposal so failing items come first; `expand --empty` to fill every leaf with no case; DIR relations between the new leaf and the target (e.g. chest -> leg must lower urgency) once relations exist.
- Relations between leaves (DIR checks across two cases) instead of only per-leaf rubrics.
- Statistics: "broke or noise" is done (Fisher per case and per node, `--ignore-noise`). Not done: a correction for many cases at once (false discovery rate); suggest how many repeats a leaf needs; the same figures in the HTML report.
- Report: cost and latency per run, filter by dimension, side-by-side reply of base vs head for a broken case.
- Publishing: decide whether casemap becomes its own repo and npm package, and whether its map UI is shared with CodeMap's webview.
- Crash reports from people who download casemap: done. Test releases (`casemap-v*` tags, `casemap.cjs` on a GitHub pre-release) build in the collector from the repository variable `CASEMAP_REPORT_URL`; crash reports go there only with `CASEMAP_REPORT=on`, `casemap feedback` goes there by default. Not done: an npm package; a signed or checksummed update check.
- Crash-fix workflow follow-ups: test it end to end once the owner adds the secrets; labels on its pull requests; a weekly summary of feedback reports (no code changes); handle more than one group per run when the queue grows; an export/backup command for the D1 database (today: `wrangler d1 export`); signed reports from casemap installs (a per-install key) if fake reports ever get past the network gate; Cloudflare Turnstile or similar is not an option for a CLI.
- Flaky test: one test in `packages/core/test/search.test.ts` failed once during a full `npm test` (the file took 3.7 s, likely a timeout under load) and passed on 4 reruns. Likely the timing test "tìm trong 5.000 hàm dưới 100 ms": it asserts the slowest of 30 searches is under 100 ms, and a GC pause while the three packages' suites run in parallel can push one over. Changing its threshold or measure would loosen a test (AGENTS.md rule 4), so it needs the owner's decision: run the bench on its own (a separate script or `--no-file-parallelism` for it), or make the slowest query cheaper. (casemap 0.1.1 release)
