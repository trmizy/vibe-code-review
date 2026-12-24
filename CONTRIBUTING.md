# Contributing to CodeMap

Thanks for helping. Bug reports with a small code sample that CodeMap reads wrongly are the most useful contribution: say what you expected (which call, route or table link) and what you got.

## Before you send a pull request

```sh
npm install
npm run build
npm run lint
npm test
```

All three must pass. The project rules in [AGENTS.md](AGENTS.md) apply to people too, in particular:

- `packages/core` must not import `vscode`.
- Do not delete, skip or loosen tests to make them pass, and do not edit a fixture's `expected.json` to match new output without explaining why the old answer was wrong.
- Explain any new dependency in the pull request.
- The extension only reads the user's repository: it never runs code from it, writes into it, or sends data off the machine. The webview uses `textContent`, not `innerHTML`, and keeps its nonce-based CSP.

## License of contributions

CodeMap is released under the [GNU AGPL v3.0](LICENSE), and the maintainer also offers it under separate commercial licenses. So that both stay possible, by submitting a contribution you agree that:

1. your contribution is licensed under the AGPL v3.0, like the rest of the project; and
2. you grant trmizy a perpetual, worldwide, royalty-free, irrevocable license to use, modify, sublicense and distribute your contribution under other license terms, including commercial ones; and
3. you wrote the contribution yourself, or otherwise have the right to submit it under these terms.

You keep the copyright to your contribution. If you cannot agree to point 2, say so in the pull request before it is merged.
