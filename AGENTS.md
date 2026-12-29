# Instructions for AI agents

The full plan is in `CODEMAP_PLAN.md`. Read it before doing anything.

## Layout

- `packages/core`: plain TypeScript (scan -> parse -> resolve -> graph -> query). Shared message types are in `packages/core/src/protocol.ts`.
  - `@codemap/core`: types and pure functions only, safe for the webview.
  - `@codemap/core/node`: scanner, parser (WASM), indexer; used only by the extension host, the CLI and tests.
  - Search: `packages/core/src/search/` (Vietnamese-English dictionary in `dictionary.vi.json`). Map layout: `layout.ts`.
  - CLI: `npm run inspect -- <repo>` and `node packages/core/dist/codemap.cjs search <repo> <keywords>` (after building the CLI).
  - Adding a language: write a `LanguageAdapter` (see `src/parse/adapter.ts`).
- `packages/extension`: VS Code API. `esbuild.mjs` bundles both the extension and the webview into `packages/extension/dist`.
- `packages/webview`: code that runs in the webview (a browser, no vscode API).
- `packages/casemap`: separate tool, not part of the extension. A case tree for AI harnesses: runs every case against a model after a change and reports what broke (`npm run casemap -- --help`, see its README). Unlike the extension, it sends cases to the model the user configures; that is its purpose. It must not import `vscode` or `@codemap/core/node`.
- `packages/casemap-collector`: small server (no dependencies) that stores casemap crash reports and feedback the user opts into. Keeps only the known report fields, no IP addresses (only a keyed hash of the network). `src/core.ts` holds the logic on the Fetch API and must not import Node modules; `server.ts` + `store-file.ts` run it on Node, `worker.ts` + `store-d1.ts` on Cloudflare Workers with D1.
- `.github/workflows/crash-fix.yml` with `packages/casemap-collector/src/queue.ts`: turns crash reports into pull requests for review. Crash reports are untrusted input. Do not loosen its patch checks (`checkPatch`) or its anti-fake gates (`whyNot`), give the model job write access, let the write job run patched code, put the API key where the model or its tests can read it (it stays with the root-owned `key-proxy`), or run anything from the workspace on the runner after the model has edited it.
- `fixtures/`: sample repositories with expected answers.
- `agents/codemap.md`: CLI instructions for AI agents (single source). `scripts/install-agent.mjs` builds the CLI (minified) and installs it as a Claude Code skill, `AGENTS.md`, a Cursor rule, Copilot and Gemini instructions.

## Commands

- `npm run build`: type-check all 3 packages, then bundle.
- `npm run lint`
- `npm test`: vitest for core, then casemap, then the collector.
- F5 in VS Code: run the extension in an Extension Development Host window.

## Rules

1. `core` must not import `vscode`. (Lint enforces this.)
2. Do only the stage you were given. Ideas outside its scope go into `BACKLOG.md`; do not implement them on your own.
3. Do not add a dependency without stating why (in your answer and in the commit message).
4. Do not delete, skip or loosen tests to get a green result. Do not edit answer files (`expected.json`) to make tests pass; if an answer looks wrong, stop and explain why.
5. The extension only reads the user's repository: it does not run code from it, does not write to it, and does not send data off the machine. The one exception is an error report about CodeMap itself (`packages/extension/src/errorReports.ts`, built by `packages/core/src/errorReport.ts`): sent only with the user's consent (`codemap.errorReports`, and never while VS Code telemetry is off), holding versions, platform and the scrubbed error, never code, file names or the workspace name. Do not add fields to it, send it without consent, or add any other network call.
6. Put data into the webview UI with `textContent`, never `innerHTML`. The webview keeps a Content Security Policy with a nonce and loads nothing from the network.
7. At the end of every stage, run `npm run build`, `npm run lint` and `npm test`, and report the real results, including failures.
