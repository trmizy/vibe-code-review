# CodeMap

[English](README.md)

![CodeMap: tìm hàm, xem sửa thì ảnh hưởng gì, rồi xem AI vừa sửa những gì](packages/extension/media/demo.gif)

Bản đồ cho source code: xem repo như một tấm bản đồ, tìm chức năng bằng tiếng Việt hay tiếng Anh, trích code đúng phạm vi để gửi AI, xem sửa một chỗ thì ảnh hưởng tới đâu, và soát những gì vừa sửa so với git. Hỗ trợ TypeScript, JavaScript, Python, Go, Java, C#, PHP, Ruby, Rust, C, C++, Kotlin, Swift, Dart. Chỉ đọc code tĩnh: không chạy code của repo, không gửi dữ liệu ra khỏi máy.

CodeMap có ba cách dùng, cùng chung một lõi phân tích (`packages/core`).

## 1. Extension VS Code

Cài "CodeMap: Code Graph & AI Context" từ [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=trmizy.codemap-ai-context). Với Cursor, Windsurf, VSCodium thì tải file `.vsix` ở [Releases](https://github.com/trmizy/vibe-code-review/releases) rồi chạy `Extensions: Install from VSIX...` (bản trên [Open VSX](https://open-vsx.org/extension/trmizy/codemap-ai-context) đang chờ duyệt). Giao diện tiếng Việt hoặc tiếng Anh, theo ngôn ngữ của VS Code hoặc setting `codemap.language`. Tự đóng gói từ mã nguồn:

```sh
npm install
npm run package
code --install-extension packages/extension/codemap-ai-context-0.1.4.vsix
```

Hướng dẫn đầy đủ (5 thao tác chính, phím tắt, giới hạn, cam kết dữ liệu không rời máy) ở [packages/extension/README.md](packages/extension/README.md).

## 2. CLI

```sh
npm install
npm run cli
node packages/core/dist/codemap.cjs search  <repo> đổi mật khẩu
node packages/core/dist/codemap.cjs extract <repo> <id hoặc từ khóa> --preset ai
node packages/core/dist/codemap.cjs impact  <repo> <id hoặc từ khóa>
node packages/core/dist/codemap.cjs changes <repo>
node packages/core/dist/codemap.cjs inspect <repo>
```

Thêm `--json` vào `search`, `impact`, `changes` để lấy kết quả máy đọc được. File `codemap.cjs` và thư mục `wasm/` bên cạnh chép đi đâu cũng chạy được, chỉ cần Node 18+.

## 3. Skill cho AI coding agent

> Gói npm `@trmizy/codemap` chưa được đăng, nên plugin Claude Code (`/plugin install codemap@codemap`) và lệnh `npx -y @trmizy/codemap ...` chưa chạy được. Trong lúc chờ, hãy cài từ bản clone repo này như dưới đây: script sẽ chép CLI vào repo của bạn và chạy được ngay. Muốn gọi CLI trực tiếp: `npm install`, `npm run cli`, rồi `node packages/core/dist/codemap.cjs search <repo> "đổi mật khẩu" --json`.

Agent dùng CLI để tìm đúng chỗ trong code, xem ảnh hưởng trước khi sửa, và soát thay đổi trước khi xong việc. Hướng dẫn cho agent viết một lần ở [agents/codemap.md](agents/codemap.md), script cài sẽ chuyển sang định dạng của từng agent:

```sh
npm install

# Claude Code, cho mọi project của bạn (~/.claude/skills/codemap)
npm run agent:install -- --claude

# Claude Code, chỉ trong một project (<repo>/.claude/skills/codemap)
npm run agent:install -- --claude-project <repo>

# Codex (AGENTS.md), Cursor (.cursor/rules), Copilot (.github/copilot-instructions.md), Gemini CLI (GEMINI.md)
npm run agent:install -- --repo <repo>
npm run agent:install -- --repo <repo> --agents codex,cursor
```

Lưu ý:

- Với `--repo`, CLI được chép vào `<repo>/.codemap/bin`, thư mục này tự bỏ qua trong git (có `.gitignore` riêng). Người khác clone repo cần chạy lại lệnh cài, nếu không file hướng dẫn sẽ trỏ tới CLI không có.
- Với `AGENTS.md`, `copilot-instructions.md`, `GEMINI.md` có sẵn, script chỉ chèn hoặc thay khối giữa `<!-- codemap:start -->` và `<!-- codemap:end -->`, phần còn lại giữ nguyên.
- Bản CLI cài cho agent được minify, nên khi CodeMap quét repo nó tự bỏ qua chính mình.
- Lần gọi CLI đầu tiên phân tích cả repo (khoảng 100 file mất dưới nửa giây, khoảng 3000 file cỡ 11 giây). Các lần sau chỉ phân tích lại file đã đổi: repo 917 file giảm từ 6.8 s xuống 1.2 s. Cache nằm trong thư mục cache của người dùng (`%LOCALAPPDATA%\codemap\cache`, `~/Library/Caches/codemap` hoặc `~/.cache/codemap`), không ghi vào repo; đổi chỗ bằng `CODEMAP_CACHE_DIR`, tắt bằng `--no-cache` hoặc `CODEMAP_NO_CACHE=1`. Cache không dùng quá 30 ngày sẽ tự xoá.

## Phát triển

```sh
npm run build   # kiểm tra kiểu 3 package rồi bundle extension
npm run lint
npm test
```

Quy tắc cho agent làm việc trên chính repo này ở [AGENTS.md](AGENTS.md), kế hoạch ở [CODEMAP_PLAN.md](CODEMAP_PLAN.md), việc để sau ở [BACKLOG.md](BACKLOG.md).

## Giấy phép

Copyright (C) 2026 trmizy. Phát hành theo [GNU AGPL v3.0](LICENSE): được dùng, sửa và chia sẻ; nếu phân phối bản đã sửa, hoặc cho người khác dùng bản đã sửa qua mạng, thì phải công khai mã nguồn theo cùng giấy phép. Muốn dùng theo điều khoản khác (ví dụ trong sản phẩm đóng mã nguồn), hãy mở issue để hỏi về giấy phép thương mại. Hướng dẫn đóng góp ở [CONTRIBUTING.md](CONTRIBUTING.md), các bước phát hành ở [docs/PUBLISHING.md](docs/PUBLISHING.md).
