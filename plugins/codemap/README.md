# CodeMap plugin for Claude Code

Adds the `codemap` skill: Claude uses the CodeMap CLI to find where a feature is implemented, check which API routes, code and tests depend on what it is about to edit, pull a function with its callers as context, and review uncommitted changes before finishing.

## Install

```text
/plugin marketplace add trmizy/vibe-code-review
/plugin install codemap@codemap
```

Requires Node 18+. The skill runs the CLI with `npx -y @trmizy/codemap@<version>`, so the first call downloads the package (about 2.3 MB) from npm. After that, CodeMap only reads your files: it never runs your project's code and sends nothing over the network.

Languages: TypeScript, JavaScript, Python, Go, Java, C#, PHP, Ruby, Rust, C, C++, Kotlin, Swift, Dart.

The skill text is generated from [agents/codemap.md](../../agents/codemap.md) by `node scripts/install-agent.mjs --plugin`. Edit that file, not `SKILL.md`.

## License

Copyright (C) 2026 trmizy. AGPL-3.0-only. See [LICENSE](../../LICENSE).
