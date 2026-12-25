# Grammar dựng riêng

Grammar không có bản dùng được trong `@vscode/tree-sitter-wasm` hay `tree-sitter-wasms` được dựng từ mã nguồn và để ở đây.

| File | Nguồn | Giấy phép |
|---|---|---|
| `tree-sitter-swift.wasm` | [alex-pinkus/tree-sitter-swift](https://github.com/alex-pinkus/tree-sitter-swift) 0.7.1 (gói npm `tree-sitter-swift@0.7.1`), dựng bằng `tree-sitter-cli@0.25.10`, kèm bản vá 64-bit cho `src/scanner.c` | MIT, xem `tree-sitter-swift.LICENSE` |

Dựng lại: `node packages/core/scripts/build-swift-grammar.mjs` (cần Docker hoặc emcc). Script ghi rõ bản vá và lý do.
SHA-256 của bản trong repo: `42fd500f028def5872bac615812d6d1c1045310db014a212fec914c54fb2fd9d`. Kết quả dựng lại có thể khác vài byte
nếu phiên bản emscripten khác.
