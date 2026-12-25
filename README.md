<p align="center"><img src="packages/extension/media/icon.png" width="96" alt=""></p>

<h1 align="center">CodeMap</h1>

<p align="center"><b>Google Maps for your source code.</b> One graph of functions, API routes and database tables, for you in VS Code and for your AI coding agent on the command line.</p>

<p align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=trmizy.codemap-ai-context"><img src="https://img.shields.io/visual-studio-marketplace/v/trmizy.codemap-ai-context?label=VS%20Code%20Marketplace" alt="VS Code Marketplace version"></a>
  <a href="https://marketplace.visualstudio.com/items?itemName=trmizy.codemap-ai-context"><img src="https://img.shields.io/visual-studio-marketplace/i/trmizy.codemap-ai-context?label=installs" alt="Installs"></a>
  <a href="https://github.com/trmizy/vibe-code-review/actions/workflows/ci.yml"><img src="https://github.com/trmizy/vibe-code-review/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue" alt="License: AGPL-3.0"></a>
</p>

<p align="center"><a href="README.vi.md">Tiếng Việt</a></p>

<p align="center"><img src="packages/extension/media/demo.gif" width="900" alt="CodeMap: search a function, see what a change would break, then review what an AI agent just changed"></p>

CodeMap reads a repository statically and links everything it can prove: who calls a function, which route a handler serves, which tables a query reads or writes, which tests cover what, and which HTTP calls or queue messages reach another service. Then it lets you:

- **search** in plain English or Vietnamese (`change password`, `POST /orders`, `hoàn tiền`);
- see the **blast radius** of a change: routes, code and tests that depend on it, with the call chain for each;
- **extract** a function with its callers, callees, routes and table schemas, ready to paste into an AI;
- **review what just changed** since `HEAD`: touched functions, deleted functions that are still called, routes to re-test, tests to run.

It never runs your code and never sends anything over the network.

**Languages:** TypeScript, JavaScript, Python, Go, Java, C#, PHP, Ruby, Rust, C, C++, Kotlin, Swift, Dart, plus SQL, Prisma and serverless configs. Framework-aware routes for Express, NestJS, Next.js, Flask, FastAPI, Django, Spring, ASP.NET Core, Laravel, Rails, Gin, Axum, Ktor, Vapor and more; ORMs from Prisma and TypeORM to JPA, EF Core, Eloquent, ActiveRecord and GORM. Full list in the [extension README](packages/extension/README.md#supported-languages-and-frameworks).

## VS Code extension

Install "CodeMap: Code Graph & AI Context" from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=trmizy.codemap-ai-context). For Cursor, Windsurf and VSCodium, install it from [Open VSX](https://open-vsx.org/extension/trmizy/codemap-ai-context) or grab the `.vsix` from [Releases](https://github.com/trmizy/vibe-code-review/releases). Then run **CodeMap: Open Map** from the command palette.

The interface is in English or Vietnamese, following VS Code's display language (or the `codemap.language` setting). The [extension README](packages/extension/README.md) explains every command.

## Use it from AI coding agents

### Claude Code plugin

```text
/plugin marketplace add trmizy/vibe-code-review
/plugin install codemap@codemap
```

Claude then uses CodeMap to locate features, check impact before editing, and review its own changes before finishing.

### Any agent, through the CLI

```sh
npx -y @trmizy/codemap search  . "change password" --json
npx -y @trmizy/codemap impact  . "<id or keyword>" --json
npx -y @trmizy/codemap extract . "<id or keyword>" --preset ai
npx -y @trmizy/codemap changes . --json
npx -y @trmizy/codemap inspect .
```

To install instructions for Codex (`AGENTS.md`), Cursor (`.cursor/rules`), Copilot (`.github/copilot-instructions.md`) or Gemini CLI (`GEMINI.md`) from a clone of this repository:

```sh
npm install
npm run agent:install -- --repo <your repo>                       # all four
npm run agent:install -- --repo <your repo> --agents codex,cursor
npm run agent:install -- --claude                                  # Claude Code skill without the plugin
```

The CLI is copied to `<your repo>/.codemap/bin` (git-ignored by its own `.gitignore`). Existing instruction files keep their content: only the block between `<!-- codemap:start -->` and `<!-- codemap:end -->` is inserted or replaced. The agent instructions live in [agents/codemap.md](agents/codemap.md).

The first CLI call parses the whole repository (about 100 files take under half a second, about 3000 files around 11 seconds). Later calls re-parse only changed files: on a 917-file repo the second call drops from 6.8 s to 1.2 s. The cache lives in your user cache folder (`%LOCALAPPDATA%\codemap\cache`, `~/Library/Caches/codemap` or `~/.cache/codemap`), never in the repository; set `CODEMAP_CACHE_DIR` to move it, and use `--no-cache` or `CODEMAP_NO_CACHE=1` to turn it off. Entries unused for 30 days are deleted.

## How it compares

| | CodeMap | Sourcegraph | Sourcetrail | AI repo maps (Aider, Repomix) |
|---|---|---|---|---|
| Runs offline, no server | yes | self-host or cloud | yes (archived) | yes |
| API routes and DB tables as nodes | yes | no | no | no |
| Cross-service links (HTTP, queues) | inferred | no | no | no |
| Impact and "what just changed" review | yes | partial | no | no |

## Development

```sh
npm install
npm run build   # typecheck the 3 packages, then bundle the extension
npm run lint
npm test
npm run package # build the .vsix locally
npm run pack:npm # build the npm CLI package into out/npm
```

Rules for agents working on this repository are in [AGENTS.md](AGENTS.md); contributions are welcome, see [CONTRIBUTING.md](CONTRIBUTING.md).

## Support the project

If CodeMap saves you time, star the repository and tell a friend. Sponsorship links will appear on the repository page once they are set up.

## License

Copyright (C) 2026 trmizy.

CodeMap is free software under the [GNU Affero General Public License v3.0](LICENSE). You can use, study, modify and share it; if you distribute a modified version, or let people use one over a network, you must publish its source under the same license.

To use CodeMap under other terms, for example inside a closed-source product, open an issue to ask about a commercial license. The names "CodeMap" and the CodeMap logo identify the official releases from this repository; forks should use a different name.

Third-party components bundled in the extension and CLI are listed in [THIRD_PARTY_NOTICES.md](packages/extension/THIRD_PARTY_NOTICES.md).
