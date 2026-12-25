---
name: codemap
description: "Static code map of the repository (TypeScript, JavaScript, Python, Go, Java, C#, PHP, Ruby, Rust, C, C++, Kotlin, Swift, Dart): find where a feature is implemented from a description (English or Vietnamese), see which API routes, code and tests depend on a function, route or DB table before editing it, extract a function with its callers as context, and review uncommitted changes (deleted functions still called, tests to run). Use when locating a feature, checking the blast radius before an edit, or reviewing changes before finishing."
---

# CodeMap: a code map for agents

CodeMap statically reads a repository (TypeScript, JavaScript, Python, Go, Java, C#, PHP, Ruby, Rust, C, C++, Kotlin, Swift, Dart) and builds a graph: functions, classes, API routes, DB tables, and the links between them (calls, imports, route handlers, table reads/writes, tests). It only reads files: it never runs the repository's code and sends nothing over the network.

How to run the CLI (needs Node 18+):

```sh
npx -y @trmizy/codemap@0.1.4 <command> <repo> ...
```

`<repo>` is the project root (usually `.`). The first call parses the whole repository (about 100 files take under half a second, about 3000 files around 11 seconds). Later calls re-parse only files whose size or modification time changed, using a cache kept in the user's cache folder (never inside the repository), so they usually take about a second. Add `--no-cache` to force a full scan. Still batch your questions instead of calling it repeatedly for nothing.

Each command prints the scan time to stderr and, if any, the number of files with syntax errors. When you see "Note: N files have syntax errors" (in Vietnamese: "Lưu ý: N file có lỗi cú pháp"), results may miss code in those files: run `inspect` to see which files, and do not conclude that something "does not exist" from CodeMap alone. Human-readable output is in English unless the machine's locale is Vietnamese; add `--lang en` or `--lang vi` to choose. Use `--json` for machine-readable results.

## When to use it

- To find where a feature is implemented, especially when you only have a description ("change password", "order total", "create order API"): run `search` before grepping blindly. Queries can be English or Vietnamese.
- Before editing a function, API route or table: run `impact` to see which routes, code and tests depend on it.
- To get context for understanding or editing a function: run `extract`. It returns the code verbatim with its callers, related routes and DB tables.
- Before finishing a change, or when reviewing uncommitted changes: run `changes` to see which functions were edited, deleted functions that are still called, routes to re-test and tests to run.

Skip it when you already know the exact file and line to edit, or for languages not listed above.

## Commands

### search: find functions, routes, tables

```sh
npx -y @trmizy/codemap@0.1.4 search . change password --json
npx -y @trmizy/codemap@0.1.4 search . POST /orders --filter api --json
npx -y @trmizy/codemap@0.1.4 search . users --filter table --json
```

Matches English, Vietnamese (with or without accents), identifiers and route paths. Short keywords that match names in the code (`rate limit ai`, `changePassword`) work better than long descriptions; if a description returns little, retry with English keywords. `--filter`: `all` (default), `api`, `table`, `function`, `popular`. `--limit N` (default 10).

Each result has `id`, `kind`, `name`, `file`, `line`, `match`, `score`, `usage` (number of uses); routes also have `handler` (the handler's id). Use `id` in the other commands. Results with `match: "code"` or `"doc"` score low and are only hints: open the file to check.

### impact: what does changing this affect

```sh
npx -y @trmizy/codemap@0.1.4 impact . "function:src/services/orderService.ts#calculateTotal" --json
```

Takes an `id` or a keyword (a keyword uses the top search result; the chosen name is printed to stderr). Result:

- `certain`: dependents reached through certain links. Each item has `category` (`api`, `test`, `code`), `depth` and `chain` (the path from that item to the target).
- `inferred`: reachable only through inferred links (a unique function-name match, or an HTTP/queue call matched to a route by path or channel name, including from another service in the repository). Read the code to confirm.
- `limits`: limits of static analysis.

### extract: get code context

```sh
npx -y @trmizy/codemap@0.1.4 extract . "function:src/services/orderService.ts#calculateTotal" --preset ai --scope direct
```

Prints Markdown to stdout: the function's code verbatim, its callers, the functions it calls, related API routes and DB tables. `--scope self|direct|all` (default `direct`). `--preset ai` is compact for agents. `--no-callers` and `--no-schema` drop those sections. If something looks like a secret, the CLI warns on stderr: do not copy that value into your answer. If you write to a file with `--out`, write to a temporary directory, not into the repository.

### changes: changes since git HEAD

```sh
npx -y @trmizy/codemap@0.1.4 changes . --json
```

The JSON contains:

- `status`: `ok`, `not-git`, `git-missing` or `error` (with `message`).
- `files`: changed files. `changed`: ids of items that were `modified` or `added`.
- `deleted`: functions deleted or renamed (ids as of HEAD). A non-empty `stillCalledBy` means current code still calls the old name at `file:line`: almost certainly a bug to fix.
- `impact`: like `impact` above, for every item in `changed`. `category: "api"` items are routes to re-test, `"test"` items are tests to run.

Needs `git`. In a repository without commits every file counts as new (`noCommits: true`).

### inspect: statistics

```sh
npx -y @trmizy/codemap@0.1.4 inspect .
```

Counts files, nodes, edges and parse errors. Use it to judge whether the map is reliable enough for this repository.

## How ids look

DB tables and collections are `table:<name>` (SQL, ORMs, MongoDB, Firestore, DynamoDB...). In a monorepo where several services define a table with the same name, the id is `table:<name>@<service dir>`. Every other id is `<kind>:<file>#<qualified name>`, for example `function:src/a.ts#calc`, `method:src/s.ts#OrderService.create`, `route:src/api.ts#POST /orders`. There are also `file:<path>` and `folder:<dir>`. Copy ids from `search` results; do not guess them.

## Limits to state when you report back

- This is static analysis. Calls through string names, events, dependency injection, reflection, macros or generated code can be missed. No visible impact does not mean the change is safe.
- A "route" is an entry point: HTTP APIs (Express, Fastify, Koa, Hono, NestJS, Next.js, SvelteKit, Nuxt, Flask, FastAPI, Django/DRF, Spring, JAX-RS, ASP.NET Core, Laravel, Symfony, Rails, Sinatra, Gin, Echo, Fiber, Chi, Axum, Actix, Rocket, Ktor, Vapor, Hummingbird, shelf, dart_frog, Crow, cpp-httplib...), message handlers, GraphQL resolvers, queue consumers, and serverless triggers (`SQS ...`, `SCHEDULE ...` from serverless.yml, SAM, Firebase Functions). Paths include prefixes mounted in other files (`app.use('/api', r)`, `include(...)`, route groups).
- HTTP calls with literal paths (`fetch`, `axios`, `requests`, RestTemplate, `HttpClient`...), message producers (`ClientProxy.send`, `queue.add`, Kafka/SQS/SNS) are linked as `inferred` to the matching route.
- `inferred` links are guesses and can be wrong. When a conclusion depends on one, read the code to confirm.
- Always open the file at `file:line` before editing. CodeMap helps you find the right place faster; it does not replace reading the code.
