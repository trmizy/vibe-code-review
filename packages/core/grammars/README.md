# Grammars built in this repository

Grammars with no usable build in `@vscode/tree-sitter-wasm` or `tree-sitter-wasms` are built from source and kept here.

| File | Source | License |
|---|---|---|
| `tree-sitter-swift.wasm` | [alex-pinkus/tree-sitter-swift](https://github.com/alex-pinkus/tree-sitter-swift) 0.7.1 (npm package `tree-sitter-swift@0.7.1`), built with `tree-sitter-cli@0.25.10`, with a 64-bit patch to `src/scanner.c` | MIT, see `tree-sitter-swift.LICENSE` |

To rebuild: `node packages/core/scripts/build-swift-grammar.mjs` (needs Docker or emcc). The script documents the patch and why it is needed.
SHA-256 of the file in the repository: `42fd500f028def5872bac615812d6d1c1045310db014a212fec914c54fb2fd9d`. A rebuild can differ by a few bytes
with a different emscripten version.
