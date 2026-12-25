# Publishing CodeMap

The steps to put CodeMap on the VS Code Marketplace, Open VSX, npm and the Claude Code plugin catalog. Every one of them is free. Each sign-in and each post is done by the account owner; the repository only prepares the files and the workflow.

## Once: create the accounts

| Where | What to do | What you keep |
|---|---|---|
| VS Code Marketplace | Go to https://marketplace.visualstudio.com/manage, sign in with a Microsoft account, and create a publisher with **ID `trmizy`** (if that ID is taken, pick another and change `"publisher"` in `packages/extension/package.json`). In the publisher, open the **Trusted Publishing** tab > Create: repository owner `trmizy`, repository `vibe-code-review`, workflow `release.yml`, environment empty. No token is needed (global Azure DevOps PATs are retired on 27 January 2027). | No secret |
| Open VSX (Cursor, Windsurf, VSCodium) | Create an Eclipse account (sign in with email, then link GitHub on the Linked Accounts page). Go to https://open-vsx.org, sign in with GitHub, open Settings > Profile > Log in with Eclipse and sign the Publisher Agreement, then create an access token (the first time, leave "Publishing only" unticked, because the workflow has to create the `trmizy` namespace). A newly created namespace must be claimed (the "Claim Ownership" button on the namespace page opens an issue on EclipseFdn/open-vsx.org); until the claim is approved, published extensions stay hidden. Then register a trusted publisher (repository `trmizy/vibe-code-review`, workflow `release.yml`) under Settings > Trusted Publishers, and delete the token and the `OVSX_PAT` secret. | Trusted Publishing, no secret (the `OVSX_PAT` secret is only for creating the namespace the first time) |
| npm (CLI for agents) | Create an account at https://www.npmjs.com with username **trmizy** (the package is `@trmizy/codemap`; with another username, change `NPM_NAME` in `scripts/build-npm-cli.mjs` and `scripts/install-agent.mjs`, then the READMEs). Turn on 2FA. Create a **Granular** access token with read and write access that may publish new packages. | Token → secret `NPM_TOKEN` |
| GitHub | Repository > Settings > Secrets and variables > Actions > New repository secret: add `OVSX_PAT` and `NPM_TOKEN` (`VSCE_PAT` only if you prefer a PAT to Trusted Publishing). The workflow skips any target whose secret is missing. | |

Never paste a token into a chat with an AI, and never commit a token to the repository.

## Every release

1. Change `"version"` in `packages/extension/package.json` (for example `0.1.0` → `0.2.0`).
2. Run `npm run release:sync`: it copies the version to the Claude Code plugin and rewrites `SKILL.md`.
3. Run `npm run build`, `npm run lint` and `npm test`.
4. Add the release notes to `packages/extension/CHANGELOG.md`.
5. Commit, then tag and push:

   ```sh
   git tag v0.2.0
   git push origin main --tags
   ```

6. The **Release** workflow (`.github/workflows/release.yml`) checks everything again, creates a GitHub Release with the `.vsix` and `.tgz` files, then publishes to the Marketplace, Open VSX and npm (where a secret or trusted publisher is set). Follow it in the repository's Actions tab.

To publish by hand instead of through the workflow:

```sh
npm run package                                                   # builds packages/extension/codemap-ai-context-<version>.vsix
npx @vscode/vsce@4.1.1 publish --packagePath packages/extension/codemap-ai-context-0.2.0.vsix -p <VSCE_PAT>
npx ovsx@1.5.0 publish packages/extension/codemap-ai-context-0.2.0.vsix -p <OVSX_PAT>
npm run pack:npm && npm publish out/npm --access public
```

## Claude Code plugin

Nothing to publish: the `.claude-plugin/marketplace.json` file in the repository is already a "marketplace". Users run:

```text
/plugin marketplace add trmizy/vibe-code-review
/plugin install codemap@codemap
```

The plugin calls the CLI through `npx @trmizy/codemap@<version>`, so **the npm package must be published first** for the plugin to work. Check before pushing: `claude plugin validate .` and `claude plugin validate plugins/codemap`.

To get into Anthropic's official plugin directory, submit it through the plugin developer page; the icon is `plugins/codemap/.claude-plugin/icon.png` (512 px). The icon is taken only once, on the first submission.

## Before the first announcement

- Record a short GIF (10–20 seconds): open the map, search, use "Impact of a change". It lives in `packages/extension/media/demo.gif` and sits at the top of both READMEs. A Marketplace page without images gets few installs. (Done; re-record it when the interface changes.)
- Consider renaming the repository `vibe-code-review` to `codemap` (Settings > General > Repository name). GitHub redirects old links, but update `repository`, `homepage` and `bugs` in `packages/extension/package.json`, the URL in `scripts/build-npm-cli.mjs`, the plugin manifests and the READMEs.
- Repository topics: `vscode-extension`, `code-visualization`, `call-graph`, `tree-sitter`, `claude-code`, `ai-agents`, `static-analysis`.
- Turn on GitHub Sponsors (https://github.com/sponsors) or create a Ko-fi page, then uncomment the matching line in `.github/FUNDING.yml`. Once there is a link, `"sponsor": { "url": "..." }` in `packages/extension/package.json` shows a Sponsor button on the Marketplace.

## About the license

- All source code is AGPL-3.0-only, with `trmizy` as the copyright holder. To use a real name, change the Copyright line in the READMEs, `CONTRIBUTING.md` and `scripts/build-npm-cli.mjs`.
- `CONTRIBUTING.md` has a clause that lets you grant commercial licenses covering other people's contributions. It is a simple version; have a lawyer review it before selling real licenses.
- Third-party components (tree-sitter and the grammars) are MIT or Unlicense, compatible with AGPL, and `THIRD_PARTY_NOTICES.md` must stay in every release.
