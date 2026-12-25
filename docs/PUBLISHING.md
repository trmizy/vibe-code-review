# Phát hành CodeMap

Các bước để đưa CodeMap lên VS Code Marketplace, Open VSX, npm và kho plugin Claude Code. Mọi nơi đều miễn phí. Mỗi bước đăng nhập và đăng bài đều do chủ tài khoản tự làm; repo chỉ chuẩn bị sẵn file và workflow.

## Một lần duy nhất: tạo tài khoản

| Nơi | Việc cần làm | Kết quả cần giữ |
|---|---|---|
| VS Code Marketplace | Vào https://marketplace.visualstudio.com/manage, đăng nhập bằng tài khoản Microsoft, tạo publisher có **ID `trmizy`** (nếu ID này đã có người lấy, chọn ID khác rồi sửa `"publisher"` trong `packages/extension/package.json`). Trong publisher, tab **Trusted Publishing** > Create: Repository owner `trmizy`, Repository `vibe-code-review`, Workflow `release.yml`, Environment để trống. Không cần token (PAT toàn cục của Azure DevOps bị khai tử 27/01/2027). | Không cần secret |
| Open VSX (Cursor, Windsurf, VSCodium) | Tạo tài khoản Eclipse (đăng nhập bằng email, rồi nối GitHub ở trang Linked Accounts). Vào https://open-vsx.org, đăng nhập bằng GitHub, Settings > Profile > Log in with Eclipse và ký Publisher Agreement, rồi tạo Access Token (lần đầu không tích "Publishing only", vì workflow cần tạo namespace `trmizy`). Namespace mới tạo phải được nhận quyền sở hữu (nút "Claim Ownership" ở trang namespace, mở issue trên EclipseFdn/open-vsx.org); chưa được duyệt thì extension đăng lên vẫn chưa hiện công khai. Sau đó đăng ký Trusted Publisher (repo `trmizy/vibe-code-review`, workflow `release.yml`) ở Settings > Trusted Publishers, rồi xóa token và secret `OVSX_PAT`. | Trusted Publishing, không cần secret (secret `OVSX_PAT` chỉ dùng để tạo namespace lần đầu) |
| npm (CLI cho agent) | Tạo tài khoản ở https://www.npmjs.com với username **trmizy** (gói tên `@trmizy/codemap`; nếu username khác thì sửa `NPM_NAME` trong `scripts/build-npm-cli.mjs` và `scripts/install-agent.mjs`, rồi sửa README). Bật 2FA. Tạo Access Token loại **Granular**, quyền Read and write, cho phép publish gói mới. | Token → secret `NPM_TOKEN` |
| GitHub | Repo > Settings > Secrets and variables > Actions > New repository secret: thêm `OVSX_PAT`, `NPM_TOKEN` (`VSCE_PAT` chỉ khi muốn dùng PAT thay cho Trusted Publishing). Thiếu secret nào thì workflow bỏ qua nơi đó. | |

Không dán token vào chat với AI, không commit token vào repo.

## Mỗi lần phát hành

1. Sửa `"version"` trong `packages/extension/package.json` (ví dụ `0.1.0` → `0.2.0`).
2. Chạy `npm run release:sync`: chép số phiên bản sang plugin Claude Code và viết lại `SKILL.md`.
3. Chạy `npm run build`, `npm run lint`, `npm test`.
4. Commit, rồi gắn tag và đẩy lên:

   ```sh
   git tag v0.2.0
   git push origin main --tags
   ```

5. Workflow **Release** (`.github/workflows/release.yml`) tự kiểm tra lại, tạo GitHub Release kèm file `.vsix` và `.tgz`, rồi đăng lên Marketplace, Open VSX và npm (nếu có secret). Theo dõi ở tab Actions của repo.

Muốn đăng tay thay vì qua workflow:

```sh
npm run package                                                   # tạo packages/extension/codemap-<phiên bản>.vsix
npx @vscode/vsce@4.1.1 publish --packagePath packages/extension/codemap-ai-context-0.2.0.vsix -p <VSCE_PAT>
npx ovsx@1.5.0 publish packages/extension/codemap-ai-context-0.2.0.vsix -p <OVSX_PAT>
npm run pack:npm && npm publish out/npm --access public
```

## Plugin Claude Code

Không cần đăng ở đâu: file `.claude-plugin/marketplace.json` trong repo đã là một "marketplace". Người dùng chạy:

```text
/plugin marketplace add trmizy/vibe-code-review
/plugin install codemap@codemap
```

Plugin gọi CLI qua `npx @trmizy/codemap@<phiên bản>`, nên **phải đăng gói npm trước** thì plugin mới chạy được. Kiểm tra trước khi đẩy: `claude plugin validate .` và `claude plugin validate plugins/codemap`.

Muốn lên danh mục plugin chính thức của Anthropic thì gửi qua trang dành cho nhà phát triển plugin; icon dùng file `plugins/codemap/.claude-plugin/icon.png` (512 px). Icon chỉ được lấy một lần khi gửi lần đầu.

## Việc nên làm trước lần đăng đầu tiên

- Quay một GIF ngắn (10–20 giây): mở bản đồ, tìm "change password", bấm "Sửa thì ảnh hưởng gì". Lưu vào `packages/extension/media/demo.gif` và chèn vào đầu cả hai README (`![CodeMap](media/demo.gif)` trong README của extension). Trang Marketplace không có ảnh thì ít người cài.
- Cân nhắc đổi tên repo `vibe-code-review` thành `codemap` (Settings > General > Repository name). GitHub tự chuyển hướng link cũ, nhưng nhớ sửa `repository`, `homepage`, `bugs` trong `packages/extension/package.json`, URL trong `scripts/build-npm-cli.mjs`, các manifest plugin và README.
- Thêm topic cho repo: `vscode-extension`, `code-visualization`, `call-graph`, `tree-sitter`, `claude-code`, `ai-agents`, `static-analysis`.
- Bật GitHub Sponsors (https://github.com/sponsors) hoặc tạo Ko-fi, rồi bỏ dấu `#` ở dòng tương ứng trong `.github/FUNDING.yml`. Khi có link, có thể thêm `"sponsor": { "url": "..." }` vào `packages/extension/package.json` để Marketplace hiện nút Sponsor.

## Nhắc về giấy phép

- Toàn bộ mã nguồn theo AGPL-3.0-only, chủ bản quyền ghi là `trmizy`. Muốn ghi tên thật thì sửa dòng Copyright trong các README, `CONTRIBUTING.md` và `scripts/build-npm-cli.mjs`.
- `CONTRIBUTING.md` có điều khoản cho phép bạn cấp giấy phép thương mại với phần người khác đóng góp. Đây là bản đơn giản; khi bắt đầu bán giấy phép thật, nên nhờ luật sư xem lại.
- Thành phần bên thứ ba (tree-sitter, các grammar) theo MIT hoặc Unlicense, dùng chung với AGPL được, và vẫn phải giữ `THIRD_PARTY_NOTICES.md` trong mọi bản phát hành.
