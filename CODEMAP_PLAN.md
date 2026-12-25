# CodeMap: Google Maps for source code

A VS Code extension for developers who vibe code: type to find, click to jump to the exact line, click again to extract. It replaces reading line by line to learn where code lives, what it runs through, and what a change would affect.

## 1. Product

| Google Maps | CodeMap |
|---|---|
| Countries, cities, buildings | Folders, files, functions |
| Search for a place | Search for functions, APIs, DB tables, code; Vietnamese works too |
| Click a place | See what it calls, who calls it, which tables it touches; open the exact line in the editor |
| Directions from A to B | The path from an API through functions to a DB table |
| Affected area | Which APIs, functions and tests a change here affects |
| Share a place | Extract code with its dependencies as Markdown for an AI or a manager |
| Live traffic | Highlight the functions an AI just changed, not committed yet |

**Not in the first version:** editing code on the map, connecting to a real database, accounts, servers, calling an AI. Everything runs on the machine.

**Differences to keep:** APIs, code and DB tables on the same map; search in Vietnamese; one-click extract; every link labeled "certain" or "inferred".

## 2. Architecture

```text
packages/
  core/       plain TypeScript, no vscode import
              scan -> parse -> resolve -> graph -> query
  extension/  VS Code API: commands, file watching, cache, opening editors
  webview/    Canvas 2D: map, search, details panel
fixtures/     small sample repositories with the correct links as answers
```

- Parser: `web-tree-sitter` (WASM), so nothing has to be built natively for each operating system.
- Languages in the first version: **TypeScript/JavaScript and Python**. Other languages are added through an adapter interface.
- `core` is separate so it tests fast, and can later become a CLI or an MCP server for AI.

### Data model

```ts
type NodeKind = 'folder' | 'file' | 'class' | 'function' | 'method' | 'route' | 'table';
type EdgeKind = 'calls' | 'imports' | 'handles' | 'reads' | 'writes' | 'uses' | 'tests';

interface CodeNode {
  id: string;            // stable across scans: path + qualified name + kind
  kind: NodeKind;
  name: string;
  file: string;
  startLine: number;     // 1-based
  endLine: number;
  parentId?: string;
  doc?: string;
  isTest: boolean;
}

interface CodeEdge {
  from: string;
  to: string;
  kind: EdgeKind;
  confidence: 'certain' | 'inferred';
  evidence: { file: string; line: number };  // the line that proves the link
}
```

### Call resolution rules

Try in order: same file -> import -> type of the variable -> parent class. If only a guess by name is left, link only when the whole repository has exactly one candidate, and mark it `inferred`. Never guess for common names such as `get`, `save`, `map`. **A missing link is better than a wrong one.**

## 3. Roadmap

| Stage | Visible result | Done when |
|---|---|---|
| 0. Foundation | F5 opens an empty webview | Build, lint and test are all green |
| 1. Reading code | A list of functions, classes, APIs | Matches the answers in fixtures |
| 2. Linking | Who calls whom, which tables are touched | `certain` links 100% correct on fixtures |
| 3. Map | Zoom, pan, click to the exact line | Smooth with 5,000 functions |
| 4. Search | Results as you type | Under 100 ms with 5,000 functions |
| 5. Extract | Markdown ready to paste | Extracted code matches the source file character for character |
| 6. Impact, directions, recent changes | Know what a change here breaks | Passes the past-bug test |
| 7. Packaging | A `.vsix` file | Installs cleanly on another machine |

**Decision point after stage 5:** use it for real on your project for a week. If you still go back to Ctrl+Shift+F, fix search and the map first; do not start stage 6.

**The past-bug test in stage 6:** take 10 bugs of the kind "changing this broke that" that really happened. Go back to the commit before the bug, click the changed function and check whether the broken place falls inside the affected area. Record how many were caught, how many were missed, and why.

## 4. How to use the prompts

1. Create a new folder, run `git init`, and put this file at the root.
2. Paste the prompts one by one. **One new chat session per stage**, so the AI is not confused by old context.
3. Move to the next prompt only after trying the "You check" part yourself, then commit.
4. If something breaks, use the bug-fix prompt at the end; do not just write "fix it".

---

## Prompt 0: Foundation

```text
Read CODEMAP_PLAN.md. Do only stage 0.

Create a strict TypeScript monorepo with npm workspaces, containing packages/core, packages/extension and packages/webview as in section 2. Use esbuild to bundle, vitest to test core, eslint to lint.

The extension has a "CodeMap: Open Map" command that opens a WebviewPanel showing the workspace name. The webview and the extension exchange messages through one shared message type (a discriminated union). The webview has a Content Security Policy with a nonce and loads nothing from the network.

Create an instruction file for AI agents at the root (AGENTS.md; if I use Claude Code, add a CLAUDE.md pointing to it) with these rules:
- core must not import vscode.
- Do only the stage you were given; ideas outside its scope go into BACKLOG.md.
- Do not add a dependency without stating why.
- Do not delete, skip or loosen tests to get a green result.
- The extension only reads the user's repository, does not run code from it, and sends no data out.
- At the end of each stage, run build, lint and test, and report the real results.

Add an F5 configuration in .vscode. Before writing code, list the files you will create in at most 15 lines, then do it.
```

**You check:** press F5, run "CodeMap: Open Map", and see the right workspace name.

## Prompt 1: Reading code

```text
Read CODEMAP_PLAN.md and AGENTS.md. Do only stage 1, in packages/core.

First create fixtures/ts-shop (Express) and fixtures/py-shop (Flask), about 8 files each, with an expected.json listing the correct nodes. I will review expected.json, so write it by reading the fixture, not from the parser's output.

Then:
1. Scanner: respect .gitignore; skip node_modules, build folders, .env* files, minified files and files over 600 KB. Report the list of skipped files.
2. Parser using web-tree-sitter through a LanguageAdapter interface, with adapters for TS/TSX/JS/JSX and Python.
3. Extract classes, functions, methods and routes, with start line, end line and doc comment.

Cases that must have tests:
- const f = () => {}, exports.f = ..., methods in objects, wrapped functions such as memo(() => {}).
- Express routes with an inline handler: router.post('/x', auth, async (req, res) => {}) is one route node, and the code inside belongs to that route.
- Flask/FastAPI routes with decorators: the route and the handler function are two nodes, linked by a handles edge.
- axios.get('/x') and supertest are not routes. Test files produce no routes.
- A function nested in another function counts toward the outer one and gets no node of its own.
- Line positions are correct when a file has Vietnamese text, emoji, a BOM or CRLF.
- A file with syntax errors does not break the whole scan.

Final report: test results, and the syntax not supported yet.
```

**You check:** read both `expected.json` files. They are the answers for every later stage, so they deserve the closest reading.

## Prompt 2: Linking

```text
Read CODEMAP_PLAN.md and AGENTS.md. Do only stage 2, in packages/core.

First add the correct edges to the fixtures' expected.json, then write code until it matches.

1. Resolve calls in exactly the order of "Call resolution rules". Support import/export with aliases, default exports, require, this/self, inheritance, variables with declared types, and functions passed as arguments such as router.get('/x', ctrl.list).
2. DB tables: read them from CREATE TABLE in .sql files, Prisma schemas, SQLAlchemy and Django models. Find where they are read and written through SQL in strings and through ORM calls.
3. Mark edges from test code as tests.
4. Every edge has a confidence and an evidence.
5. Query API: callersOf, calleesOf, impactOf(id) walking back several levels with the path, findPath(a, b).

Cases that must have tests:
- Two functions with the same name in two files: never link the wrong one.
- save(), get(), map() with an unknown receiver: do not link.
- A Prisma model with the same name as a TypeScript type: using that type does not count as touching the database.
- Ordinary English strings such as "update from the server" are not SQL.
- Call cycles do not hang impactOf and findPath.

Resolution must use an index, not rescan every node for each file. Add a CLI command "npm run inspect -- <repo path>" that prints the number of nodes, edges and inferred edges, the run time, and 20 random inferred edges for me to check.

Do not edit expected.json to make tests pass. If an answer looks wrong, stop and explain why.
```

**You check:** run `inspect` on your real project and check the 20 inferred links. If more than 3 are wrong, tighten the rules before going on.

## Prompt 3: Map

```text
Read CODEMAP_PLAN.md and AGENTS.md. Do only stage 3.

Draw the map with Canvas 2D in packages/webview, without a graph library.

Layout: a nested treemap of folder > file > function, area by number of lines (compressed with a power so short functions are still visible). DB tables live in a separate zone. Positions must be stable: rescanning unchanged code keeps the map the same, because users remember places.

Show by zoom level: far away only folder names, closer the files, closer still the functions. Draw only what is inside the viewport. Text never overflows its box and never overlaps.

Colors: functions white, APIs orange, DB tables blue, folders a light background. Use VS Code theme color variables for panels and text, working in both light and dark themes.

Interaction:
- Scroll to zoom at the cursor, drag to pan, a fit-everything button.
- Single click: select, and show a details panel with location, doc, called by, calls, DB tables, tests; draw the links, dashed for inferred edges.
- Double click, or the "Open code" button: open the file at the exact line in the editor beside.
- The reverse command in the editor: "CodeMap: Reveal in Map" for the function at the cursor.
- Everything in the details panel works with the keyboard.

When a file is saved, rescan only that file and update the related edges. Cache the index in the extension's storage, never in the repository.

Put names and code into the UI with textContent, never innerHTML. Generate fake data with 5,000 functions and measure the time to draw one frame; report the real number.
```

**You check:** pick 5 functions you know, find them on the map by eye, double-click and check that you land on the right line.

## Prompt 4: Search

```text
Read CODEMAP_PLAN.md and AGENTS.md. Do only stage 4.

The search box always sits on the map; add a "CodeMap: Search" command with a shortcut. The logic lives in core.

Ranking: exact name match > starts with > contains > path match > doc match > code content match. Results from test code rank lower. Split camelCase and snake_case.

Vietnamese: typing with or without accents both work. A Vietnamese-to-English dictionary in its own JSON file, for example "đăng nhập" -> login, signin, auth; "đơn hàng" -> order; "hoàn tiền" -> refund. Create about 80 common web-app entries, and let users add their own through the codemap.dictionary setting.

Filters: API, DB tables, Functions, Most used. Arrow keys to choose, Enter to fly there, Esc to clear. An API and its handler are merged into one result.

Write ranking tests with at least 15 queries on fixtures, including queries with no result. Measure search time with 5,000 functions and report the real number.
```

**You check:** type 10 things you really had to find this week. Count how often the right result is in the top 3; under 8, do not go on.

## Prompt 5: Extract

```text
Read CODEMAP_PLAN.md and AGENTS.md. Do only stage 5.

An "Extract" button on every item creates Markdown with: name, location, branch and commit, related APIs, callers, then the code file by file with line numbers.

Options: this code only; with the code it calls directly (default); with every dependency in the repository. Toggles for the list of callers and the schemas of related DB tables.

- Merge overlapping snippets, never repeat code.
- Take the current content in the editor, including unsaved changes; if the index is stale, rescan the file first.
- Show the number of lines and the estimated number of tokens, clearly labeled as an estimate.
- Before copying, warn if a string looks like a secret key.
- Actions: Copy, Save .md file, Open in new tab.
- Add presets "For AI" (with an empty request line) and "For a manager" (link summary first, code last).

Test: extracted code matches the source file character for character, even when the code contains ``` inside.
```

**You check:** extract a real flow, paste it into an AI and ask it to fix something. If the AI has to ask for another file, write that file down: the dependencies are missing it.

## Prompt 6: Impact, directions, recent changes

```text
Read CODEMAP_PLAN.md and AGENTS.md. Do only stage 6.

1. "Impact of a change": show the number of APIs, places in code and tests; color by distance; each item says which functions it goes through. Separate the part that relies on inferred links.
2. "Directions": pick a start and an end point, show each step, and allow extracting the whole path. If there is no path, say so clearly, and try the opposite direction.
3. "Recent changes": take git diff against HEAD, including new untracked files; highlight changed functions and merge their affected areas. This is the screen to look at after each time an AI writes code: which functions the AI touched, what is outside the requested scope, which APIs to retest, which tests to run.
4. Deleted functions: compare with the version at HEAD and report places that still call them.

Always show the limits: the map reads code statically and can miss calls through string names, events, queues, dependency injection. Never use the word "safe" as a conclusion.

Test on a temporary git repository: change a function body, rename, delete, add a new file, a repository with no commit yet, a folder that is not a git repository.
```

**You check:** run the "past-bug test" from section 3.

## Prompt 7: Packaging

```text
Read CODEMAP_PLAN.md and AGENTS.md. Do only stage 7.

Package a .vsix with every WASM file and no extra files. Write a README: installation, the 5 main actions, supported languages, limits, and the promise that data never leaves the machine (check the code again to be sure this is true). Check the licenses of the dependencies.

Try it on an empty workspace, a repository without git, a multi-root workspace, an untrusted workspace, and a large repository. Report scan time, RAM and the errors found. Do not publish.
```

**You check:** install the `.vsix` into a clean VS Code and open a real project.

---

## Bug-fix prompt

```text
Bug: [what I did] -> [what happened]. Expected: [what should happen].
Repository or fixture to reproduce it: [path].

In this order: reproduce the bug with a failing test, point to the cause with file and line, fix it where it starts, rerun every test. Do not refactor anything else. If you cannot reproduce it, say so and ask me; do not guess.
```

## Review prompt (in a new chat session, at the end of each stage)

```text
Read CODEMAP_PLAN.md and AGENTS.md. You are the reviewer, not the author of this code. Only read and run checks; do not edit files.

Compare the git diff of stage [N] with the requirements in the plan. Run build, lint and test yourself. Answer briefly:
1. Requirements not met, or met without a test.
2. Real bugs, with file:line and how to reproduce them.
3. Changes outside the scope.
4. At most 3 passages I should read myself, each with the question it should answer.
Conclusion: ready to commit or not.
```
