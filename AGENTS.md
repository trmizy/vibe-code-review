# Hướng dẫn cho AI agent

Kế hoạch đầy đủ nằm trong `CODEMAP_PLAN.md`. Đọc nó trước khi làm bất cứ việc gì.

## Cấu trúc

- `packages/core`: TypeScript thuần (scan -> parse -> resolve -> graph -> query). Kiểu message dùng chung nằm ở `packages/core/src/protocol.ts`.
  - `@codemap/core`: chỉ kiểu và hàm thuần, an toàn cho webview.
  - `@codemap/core/node`: scanner, parser (WASM), indexer; chỉ dùng trong extension host, CLI và test.
  - Tìm kiếm: `packages/core/src/search/` (từ điển Việt-Anh ở `dictionary.vi.json`). Layout bản đồ: `layout.ts`.
  - CLI: `npm run inspect -- <repo>` và `node packages/core/dist/codemap.cjs search <repo> <từ khóa>` (sau khi build CLI).
  - Thêm ngôn ngữ: viết một `LanguageAdapter` (xem `src/parse/adapter.ts`).
- `packages/extension`: VS Code API. `esbuild.mjs` bundle cả extension lẫn webview vào `packages/extension/dist`.
- `packages/webview`: mã chạy trong webview (trình duyệt, không có API vscode).
- `fixtures/`: repo mẫu kèm đáp án.
- `agents/codemap.md`: hướng dẫn dùng CLI cho AI agent (nguồn duy nhất). `scripts/install-agent.mjs` dựng CLI (minify) và cài thành skill Claude Code, `AGENTS.md`, rule Cursor, Copilot, Gemini.

## Lệnh

- `npm run build`: kiểm tra kiểu cả 3 package rồi bundle.
- `npm run lint`
- `npm test`: vitest cho core.
- F5 trong VS Code: chạy extension trong cửa sổ Extension Development Host.

## Quy tắc

1. `core` không được import `vscode`. (Lint chặn quy tắc này.)
2. Chỉ làm đúng giai đoạn được giao. Ý tưởng ngoài phạm vi ghi vào `BACKLOG.md`, không tự làm.
3. Không thêm dependency khi chưa nêu lý do (trong câu trả lời và trong commit message).
4. Không xóa, skip hay nới test để có kết quả xanh. Không sửa file đáp án (`expected.json`) để test qua; nếu thấy đáp án sai thì dừng lại và nêu lý do.
5. Extension chỉ đọc repo của người dùng: không chạy code trong đó, không ghi vào đó, không gửi dữ liệu ra ngoài máy.
6. Chèn dữ liệu vào giao diện webview bằng `textContent`, không dùng `innerHTML`. Webview giữ Content Security Policy có nonce và không tải gì từ mạng.
7. Kết thúc mỗi giai đoạn phải chạy `npm run build`, `npm run lint`, `npm test` và báo kết quả thật, kể cả khi lỗi.
