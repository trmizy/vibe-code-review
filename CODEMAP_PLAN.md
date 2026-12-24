# CodeMap: Google Maps cho source code

Extension VS Code dành cho dev vibe code: gõ là tìm thấy, bấm là tới đúng dòng, bấm lần nữa là trích xuất. Thay cho việc đọc từng dòng để biết code nằm đâu, chạy qua đâu và sửa thì ảnh hưởng gì.

## 1. Sản phẩm

| Google Maps | CodeMap |
|---|---|
| Quốc gia, thành phố, tòa nhà | Thư mục, file, hàm |
| Tìm địa điểm | Tìm hàm, API, bảng DB, đoạn code; gõ tiếng Việt cũng được |
| Bấm vào địa điểm | Xem nó gọi ai, ai gọi nó, đụng bảng nào; mở đúng dòng trong editor |
| Chỉ đường A tới B | Đường đi từ API qua các hàm tới bảng DB |
| Vùng bị ảnh hưởng | Sửa chỗ này thì API, hàm, test nào bị ảnh hưởng |
| Chia sẻ địa điểm | Trích xuất code kèm phụ thuộc thành Markdown cho AI hoặc sếp |
| Tin giao thông mới | Tô màu những hàm AI vừa sửa, chưa commit |

**Không làm ở bản đầu:** sửa code trực tiếp trên bản đồ, kết nối DB thật, tài khoản, server, gọi AI. Mọi thứ chạy trên máy.

**Điểm khác cần giữ:** API, code và bảng DB nằm trên cùng một bản đồ; tìm bằng tiếng Việt; trích xuất một chạm; mọi liên kết ghi rõ "chắc chắn" hay "suy đoán".

## 2. Kiến trúc

```text
packages/
  core/       TypeScript thuần, không import vscode
              scan -> parse -> resolve -> graph -> query
  extension/  VS Code API: lệnh, theo dõi file, cache, mở editor
  webview/    Canvas 2D: bản đồ, tìm kiếm, bảng chi tiết
fixtures/     repo mẫu nhỏ kèm đáp án liên kết đúng
```

- Parser: `web-tree-sitter` (WASM), để không phải build native cho từng hệ điều hành.
- Ngôn ngữ bản đầu: **TypeScript/JavaScript và Python**. Thêm ngôn ngữ khác qua một interface adapter.
- `core` tách riêng để test nhanh, và sau này làm được CLI hoặc MCP server cho AI dùng.

### Mô hình dữ liệu

```ts
type NodeKind = 'folder' | 'file' | 'class' | 'function' | 'method' | 'route' | 'table';
type EdgeKind = 'calls' | 'imports' | 'handles' | 'reads' | 'writes' | 'uses' | 'tests';

interface CodeNode {
  id: string;            // ổn định giữa các lần quét: đường dẫn + tên đầy đủ + kind
  kind: NodeKind;
  name: string;
  file: string;
  startLine: number;     // tính từ 1
  endLine: number;
  parentId?: string;
  doc?: string;
  isTest: boolean;
}

interface CodeEdge {
  from: string;
  to: string;
  kind: EdgeKind;
  confidence: 'certain' | 'inferred';
  evidence: { file: string; line: number };  // dòng chứng minh liên kết
}
```

### Quy tắc nối lời gọi

Thử theo thứ tự: cùng file -> import -> kiểu của biến -> class cha. Nếu chỉ còn cách đoán theo tên thì chỉ nối khi cả repo có đúng một ứng viên, và đánh dấu `inferred`. Không đoán với tên phổ biến như `get`, `save`, `map`. **Thiếu một liên kết vẫn tốt hơn vẽ một liên kết sai.**

## 3. Lộ trình

| Giai đoạn | Kết quả thấy được | Xong khi |
|---|---|---|
| 0. Nền | Bấm F5 mở được webview trống | Build, lint, test đều xanh |
| 1. Đọc code | Danh sách hàm, class, API | Khớp đáp án trong fixtures |
| 2. Nối liên kết | Biết ai gọi ai, đụng bảng nào | Liên kết `certain` đúng 100% trên fixtures |
| 3. Bản đồ | Zoom, kéo, bấm tới đúng dòng | Mượt với 5.000 hàm |
| 4. Tìm kiếm | Gõ là ra | Dưới 100 ms với 5.000 hàm |
| 5. Trích xuất | Markdown dán được ngay | Code trích ra khớp từng ký tự với file gốc |
| 6. Ảnh hưởng, chỉ đường, vừa sửa | Biết sửa đây hỏng đâu | Qua thử nghiệm bug cũ |
| 7. Đóng gói | File `.vsix` | Cài sạch trên máy khác |

**Mốc quyết định sau giai đoạn 5:** dùng thật trên dự án của bạn trong một tuần. Nếu bạn vẫn quay về Ctrl+Shift+F thì sửa tìm kiếm và bản đồ trước, chưa làm tiếp giai đoạn 6.

**Thử nghiệm bug cũ ở giai đoạn 6:** lấy 10 bug kiểu "sửa đây hỏng kia" đã xảy ra. Quay về commit trước khi lỗi, bấm vào hàm bị sửa và xem nơi hỏng có nằm trong vùng ảnh hưởng không. Ghi lại số bắt được, số bỏ sót và lý do.

## 4. Cách dùng bộ prompt

1. Tạo thư mục mới, chạy `git init`, đặt file này ở thư mục gốc.
2. Dán lần lượt từng prompt. **Mỗi giai đoạn một phiên chat mới**, để AI không bị rối bởi ngữ cảnh cũ.
3. Chỉ sang prompt sau khi đã tự thử phần "Bạn kiểm tra", rồi commit.
4. Nếu lỗi, dùng Prompt sửa lỗi ở cuối, đừng chỉ nhắn "sửa đi".

---

## Prompt 0: Dựng nền

```text
Đọc CODEMAP_PLAN.md. Chỉ làm giai đoạn 0.

Tạo monorepo TypeScript strict dùng npm workspaces, gồm packages/core, packages/extension, packages/webview như mục 2. Dùng esbuild để bundle, vitest để test core, eslint để lint.

Extension có lệnh "CodeMap: Mở bản đồ", mở một WebviewPanel hiện tên workspace. Webview và extension trao đổi qua một kiểu message dùng chung (discriminated union). Webview có Content Security Policy với nonce, không tải gì từ mạng.

Tạo file hướng dẫn cho AI agent ở thư mục gốc (AGENTS.md; nếu tôi dùng Claude Code thì thêm CLAUDE.md trỏ tới nó) với các quy tắc:
- core không được import vscode.
- Chỉ làm đúng giai đoạn được giao; ý tưởng ngoài phạm vi ghi vào BACKLOG.md.
- Không thêm dependency khi chưa nêu lý do.
- Không xóa, skip hay nới test để có kết quả xanh.
- Extension chỉ đọc repo của người dùng, không chạy code trong đó, không gửi dữ liệu ra ngoài.
- Kết thúc mỗi giai đoạn phải chạy build, lint, test và báo kết quả thật.

Thêm cấu hình F5 trong .vscode. Trước khi viết code, liệt kê các file sẽ tạo trong tối đa 15 dòng, rồi làm luôn.
```

**Bạn kiểm tra:** bấm F5, chạy lệnh "CodeMap: Mở bản đồ", thấy đúng tên workspace.

## Prompt 1: Đọc code

```text
Đọc CODEMAP_PLAN.md và AGENTS.md. Chỉ làm giai đoạn 1, trong packages/core.

Trước tiên tạo fixtures/ts-shop (Express) và fixtures/py-shop (Flask), mỗi cái khoảng 8 file, kèm expected.json ghi các node đúng. Tôi sẽ duyệt expected.json, nên viết nó từ việc đọc fixture, không sinh từ output của parser.

Sau đó làm:
1. Scanner: tôn trọng .gitignore; bỏ qua node_modules, thư mục build, file .env*, file minified và file trên 600 KB. Báo danh sách file bị bỏ qua.
2. Parser dùng web-tree-sitter qua interface LanguageAdapter, có adapter cho TS/TSX/JS/JSX và Python.
3. Trích xuất class, function, method, route, kèm dòng bắt đầu, dòng kết thúc và doc comment.

Các trường hợp bắt buộc có test:
- const f = () => {}, exports.f = ..., method trong object, hàm bọc như memo(() => {}).
- Route Express có handler inline: router.post('/x', auth, async (req, res) => {}) là một node route, code bên trong thuộc về route đó.
- Route Flask/FastAPI dùng decorator: route và hàm xử lý là hai node, nối bằng cạnh handles.
- axios.get('/x') và supertest không phải route. File test không sinh ra route.
- Hàm lồng trong hàm khác tính vào hàm cha, không tạo node riêng.
- Vị trí dòng đúng khi file có tiếng Việt, emoji, BOM hoặc CRLF.
- File sai cú pháp không làm hỏng cả lần quét.

Báo cáo cuối: kết quả test, và những cú pháp chưa hỗ trợ.
```

**Bạn kiểm tra:** đọc hai file `expected.json`. Đây là đáp án cho mọi giai đoạn sau, nên đáng đọc kỹ nhất.

## Prompt 2: Nối liên kết

```text
Đọc CODEMAP_PLAN.md và AGENTS.md. Chỉ làm giai đoạn 2, trong packages/core.

Bổ sung các cạnh đúng vào expected.json của fixtures trước, rồi viết code cho tới khi khớp.

1. Nối lời gọi theo đúng thứ tự trong "Quy tắc nối lời gọi". Hỗ trợ import/export có alias, default export, require, this/self, kế thừa, biến có kiểu khai báo, và hàm truyền làm tham số như router.get('/x', ctrl.list).
2. Bảng DB: đọc từ CREATE TABLE trong .sql, schema Prisma, model SQLAlchemy và Django. Tìm nơi đọc và ghi qua câu SQL trong chuỗi và qua lời gọi ORM.
3. Đánh dấu cạnh từ code test là tests.
4. Mỗi cạnh có confidence và evidence.
5. API truy vấn: callersOf, calleesOf, impactOf(id) đi ngược nhiều tầng kèm đường đi, findPath(a, b).

Các trường hợp bắt buộc có test:
- Hai hàm trùng tên ở hai file: không được nối nhầm.
- save(), get(), map() không rõ đối tượng: không nối.
- Tên model Prisma trùng tên một type TypeScript: dùng type đó không tính là đụng DB.
- Chuỗi tiếng Anh thường như "update from the server" không phải SQL.
- Vòng lặp gọi nhau không làm treo impactOf và findPath.

Thuật toán nối phải dùng index, không quét lại toàn bộ node cho mỗi file. Thêm lệnh CLI "npm run inspect -- <đường dẫn repo>" in số node, số cạnh, số cạnh inferred, thời gian chạy và 20 cạnh inferred ngẫu nhiên để tôi soát.

Không được sửa expected.json để test qua. Nếu thấy đáp án sai, dừng lại và nêu lý do.
```

**Bạn kiểm tra:** chạy `inspect` trên dự án thật của bạn, soát 20 liên kết suy đoán. Nếu sai quá 3 thì siết quy tắc trước khi đi tiếp.

## Prompt 3: Bản đồ

```text
Đọc CODEMAP_PLAN.md và AGENTS.md. Chỉ làm giai đoạn 3.

Vẽ bản đồ bằng Canvas 2D trong packages/webview, không dùng thư viện đồ thị.

Bố cục: treemap lồng nhau thư mục > file > hàm, diện tích theo số dòng (nén bằng lũy thừa để hàm ngắn vẫn thấy được). Bảng DB nằm trong một khu riêng. Vị trí phải ổn định: quét lại mà code không đổi thì bản đồ giữ nguyên, vì người dùng nhớ chỗ.

Hiển thị theo mức zoom: xa chỉ thấy tên thư mục, gần hơn thấy file, gần nữa thấy hàm. Chỉ vẽ phần đang nằm trong khung nhìn. Chữ không tràn khỏi ô và không đè nhau.

Màu: hàm trắng, API cam, bảng DB xanh dương, nền thư mục nhạt. Dùng biến màu của theme VS Code cho panel và chữ, chạy được cả sáng lẫn tối.

Thao tác:
- Lăn chuột để zoom tại con trỏ, kéo để di chuyển, nút xem toàn bộ.
- Bấm một lần: chọn, hiện bảng chi tiết gồm vị trí, doc, được gọi bởi, gọi tới, bảng DB, test; vẽ đường nối, nét đứt cho cạnh inferred.
- Bấm đúp, hoặc nút "Mở code": mở file đúng dòng trong editor bên cạnh.
- Lệnh ngược lại trong editor: "CodeMap: Hiện trên bản đồ" cho hàm tại con trỏ.
- Mọi thao tác trong bảng chi tiết dùng được bằng bàn phím.

Khi file được lưu, chỉ quét lại file đó rồi cập nhật cạnh liên quan. Cache index trong storage của extension, không ghi vào repo.

Chèn tên và code vào giao diện bằng textContent, không dùng innerHTML. Tạo dữ liệu giả 5.000 hàm và đo thời gian vẽ một khung hình; báo số đo thật.
```

**Bạn kiểm tra:** chọn 5 hàm bạn thuộc, tìm bằng mắt trên bản đồ, bấm đúp và xem có tới đúng dòng không.

## Prompt 4: Tìm kiếm

```text
Đọc CODEMAP_PLAN.md và AGENTS.md. Chỉ làm giai đoạn 4.

Ô tìm kiếm luôn nằm trên bản đồ, thêm lệnh "CodeMap: Tìm" có phím tắt. Logic nằm trong core.

Xếp hạng: khớp chính xác tên > bắt đầu bằng > chứa > khớp đường dẫn > khớp doc > khớp nội dung code. Kết quả từ code test xếp sau. Tách camelCase và snake_case.

Tiếng Việt: gõ có dấu hay không dấu đều được. Có từ điển Việt sang Anh trong file JSON riêng, ví dụ "đăng nhập" -> login, signin, auth; "đơn hàng" -> order; "hoàn tiền" -> refund. Tạo khoảng 80 mục thường gặp trong web app, và cho người dùng thêm mục riêng qua setting codemap.dictionary.

Bộ lọc: API, Bảng DB, Hàm, Dùng nhiều nhất. Phím mũi tên để chọn, Enter để bay tới, Esc để xóa. API và hàm xử lý của nó gộp thành một kết quả.

Viết test xếp hạng với ít nhất 15 truy vấn trên fixtures, gồm cả truy vấn không có kết quả. Đo thời gian tìm với 5.000 hàm và báo số thật.
```

**Bạn kiểm tra:** gõ 10 thứ bạn thật sự phải tìm tuần này. Đếm số lần kết quả đúng nằm trong 3 dòng đầu; dưới 8 thì chưa đi tiếp.

## Prompt 5: Trích xuất

```text
Đọc CODEMAP_PLAN.md và AGENTS.md. Chỉ làm giai đoạn 5.

Nút "Trích xuất" trên mọi mục, tạo Markdown gồm: tên, vị trí, nhánh và commit, API liên quan, nơi gọi, rồi code theo từng file kèm số dòng.

Lựa chọn: chỉ đoạn này; kèm code nó gọi trực tiếp (mặc định); kèm toàn bộ phụ thuộc trong repo. Có ô bật tắt danh sách nơi gọi và schema bảng DB liên quan.

- Gộp các đoạn chồng nhau, không lặp code.
- Lấy nội dung hiện tại trong editor, kể cả phần chưa lưu; nếu index đã cũ thì quét lại file trước.
- Hiện số dòng và số token ước lượng, ghi rõ là ước lượng.
- Trước khi sao chép, cảnh báo nếu thấy chuỗi giống khóa bí mật.
- Hành động: Sao chép, Lưu file .md, Mở trong tab mới.
- Thêm preset "Cho AI" (kèm dòng yêu cầu để trống) và "Cho sếp" (tóm tắt liên kết trước, code để cuối).

Test: code trích ra khớp từng ký tự với file gốc, kể cả khi code chứa dấu ``` bên trong.
```

**Bạn kiểm tra:** trích xuất một luồng thật, dán vào AI và nhờ nó sửa. Nếu AI phải hỏi thêm file nào, ghi lại file đó vì phần phụ thuộc đang thiếu.

## Prompt 6: Ảnh hưởng, chỉ đường, vừa sửa

```text
Đọc CODEMAP_PLAN.md và AGENTS.md. Chỉ làm giai đoạn 6.

1. "Sửa thì ảnh hưởng gì": hiện số API, số nơi trong code, số test; tô màu theo khoảng cách; mỗi mục ghi đi qua hàm nào. Tách riêng phần dựa trên liên kết inferred.
2. "Chỉ đường": chọn điểm đầu và điểm cuối, hiện từng chặng, trích xuất được cả đường đi. Nếu không có đường thì nói rõ, và thử chiều ngược lại.
3. "Vừa sửa": lấy git diff so với HEAD, gồm cả file mới chưa track; tô các hàm bị đổi và gộp vùng ảnh hưởng của chúng. Đây là màn hình xem sau mỗi lần AI viết code: AI đã đụng hàm nào, ngoài phạm vi yêu cầu có gì, API nào nên thử lại, test nào nên chạy.
4. Hàm bị xóa: so với phiên bản ở HEAD và báo nơi vẫn còn gọi tới.

Luôn hiện giới hạn: bản đồ đọc code tĩnh, có thể bỏ sót lời gọi qua tên chuỗi, event, queue, dependency injection. Không dùng chữ "an toàn" để kết luận.

Test trên một git repo tạm: sửa thân hàm, đổi tên, xóa, thêm file mới, repo chưa có commit nào, thư mục không phải git.
```

**Bạn kiểm tra:** làm "Thử nghiệm bug cũ" ở mục 3.

## Prompt 7: Đóng gói

```text
Đọc CODEMAP_PLAN.md và AGENTS.md. Chỉ làm giai đoạn 7.

Đóng gói .vsix gồm đủ file WASM và không có file thừa. Viết README tiếng Việt: cài đặt, 5 thao tác chính, ngôn ngữ hỗ trợ, giới hạn, và cam kết dữ liệu không rời máy (kiểm tra lại code để chắc câu này đúng). Kiểm tra license của các dependency.

Thử trên workspace trống, repo không có git, multi-root, workspace chưa được trust, và một repo lớn. Báo thời gian quét, RAM và lỗi gặp phải. Không publish.
```

**Bạn kiểm tra:** cài file `.vsix` vào một VS Code sạch rồi mở dự án thật.

---

## Prompt sửa lỗi

```text
Lỗi: [điều tôi làm] -> [điều xảy ra]. Đáng lẽ: [điều mong đợi].
Repo hoặc fixture để tái hiện: [đường dẫn].

Làm theo thứ tự: tái hiện lỗi bằng một test thất bại, chỉ ra nguyên nhân kèm file và dòng, sửa ở chỗ gây lỗi, chạy lại toàn bộ test. Không refactor phần khác. Nếu không tái hiện được thì nói rõ và hỏi tôi, đừng đoán.
```

## Prompt nghiệm thu (dùng ở phiên chat mới, cuối mỗi giai đoạn)

```text
Đọc CODEMAP_PLAN.md và AGENTS.md. Bạn là reviewer, không phải người viết code này. Chỉ đọc và chạy kiểm tra, không sửa file.

Đối chiếu git diff của giai đoạn [N] với yêu cầu trong plan. Tự chạy build, lint, test. Trả lời ngắn:
1. Yêu cầu nào chưa đạt, hoặc đạt mà không có test.
2. Lỗi thật, kèm file:dòng và cách tái hiện.
3. Thay đổi ngoài phạm vi.
4. Tối đa 3 đoạn tôi nên tự đọc, mỗi đoạn kèm câu hỏi cần trả lời.
Kết luận: commit được hay chưa.
```
