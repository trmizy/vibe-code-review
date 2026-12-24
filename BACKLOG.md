# Backlog

Ý tưởng ngoài phạm vi giai đoạn đang làm. Ghi ngắn: ý tưởng, lý do, giai đoạn phát hiện.

## Từ giai đoạn 1

- Express chuỗi `app.route('/x').get(h).post(h)`: chưa nhận là route. (Giai đoạn 1)
- Gộp tiền tố khi mount router ở file khác (`app.use('/api', ordersRouter)`, `register_blueprint(url_prefix=...)`): cần biết liên kết giữa file, để giai đoạn 2. (Giai đoạn 1)
- Class-based view của Flask (`MethodView`, `add_url_rule`): chưa nhận là route. (Giai đoạn 1; NestJS và Django đã làm ở đợt 8)
- `namespace`/`declare module` trong TS: hàm bên trong chưa được lấy. (Giai đoạn 1)
- Route path là biến hoặc regex (`router.get(PATHS.x, h)`, `/^\/x/`): bỏ qua. (Giai đoạn 1)

## Từ giai đoạn 2

- ORM JS khác Prisma (TypeORM, Sequelize, Drizzle, Knex, Mongoose): chưa nhận truy cập bảng. (Giai đoạn 2)
- `session.add(obj)` khi obj là biến (không phải `Model(...)` ngay tại chỗ): chưa biết bảng. (Giai đoạn 2)
- Nối test với route qua đường dẫn (`request(app).post('/api/orders')`): cần gộp tiền tố mount router trước. (Giai đoạn 2)
- Workspace package trong monorepo (`import x from '@acme/ui'` trỏ tới packages/ui): chưa phân giải. (Giai đoạn 2)
- Kế thừa model Django/SQLAlchemy qua class cha trong repo (class X(BaseModel) với BaseModel là models.Model): chưa nhận là bảng. (Giai đoạn 2)

## Từ giai đoạn 3

- Minimap góc dưới và thanh "đường dẫn" (breadcrumb) của ô đang xem.
- Gom cạnh (edge bundling) khi một node có hàng trăm caller; hiện đang vẽ từng đường.
- Layout giữ vị trí cũ khi thêm/xoá file (hiện đổi file có thể làm các ô lân cận dịch chuyển nhẹ).
- Theo dõi thay đổi `.gitignore` lồng nhau ngay lập tức (hiện chỉ quét lại khi lưu `.gitignore` trong VS Code hoặc khi có file tạo/xoá).
- Test tự động trong Extension Host thật (@vscode/test-electron) — cần tải VS Code; hiện kiểm tra bằng smoke test với vscode giả.

## Từ giai đoạn 4

- Tìm mờ (gõ sai chính tả, ví dụ "oderService"): hiện chỉ khớp chuỗi con.
- Tô sáng tất cả kết quả trên bản đồ khi đang gõ (hiện chỉ bay tới kết quả được chọn).
- Học từ lựa chọn của người dùng: kết quả hay được chọn xếp lên trên.
- Từ chỉ HTTP method ("post", "get") trong bản dịch có thể khớp nhầm route; đã bỏ "post" khỏi "bài viết", cần theo dõi thêm trên dự án thật.

## Từ giai đoạn 5

- Trích xuất nhiều mục cùng lúc (chọn nhiều ô trên bản đồ rồi trích một lần).
- Ước lượng token theo tokenizer thật của từng model (hiện là số ký tự / 4, đã ghi rõ là ước lượng).
- Tuỳ chọn che (redact) chuỗi giống khóa bí mật thay vì chỉ cảnh báo.
- Kèm type/interface mà đoạn code dùng (hiện chỉ theo cạnh calls/handles/uses).

## Từ giai đoạn 6

- "Thử nghiệm bug cũ" (mục 3 của plan) cần lịch sử bug thật của dự án: người dùng tự làm, ghi số bắt được / bỏ sót.
- So với nhánh khác ngoài HEAD (ví dụ `main`), để xem cả một PR.
- Theo dõi lời gọi qua event/queue/DI theo quy ước của từng framework (NestJS providers, Celery task...).
- MCP server cho agent AI (gọi trực tiếp search/extract/impact/changes thay vì qua CLI) — cần thêm dependency SDK MCP.

## Từ giai đoạn 7

- Chọn giấy phép cho chính dự án (hiện `UNLICENSED`, đóng gói với `--skip-license`).
- Icon cho extension.
- Repo lớn: thử trên django (2988 file, 44.733 nút, 75.758 cạnh) mất 11,2 s quét, RSS 436 MB, và message graph gửi sang webview khoảng 44 MB. Nên gửi graph nén/rút gọn (bỏ trường thừa, chỉ gửi nút ở mức zoom hiện tại) hoặc chia nhỏ theo thư mục.
- Chưa thử trong Extension Host thật (mới chạy bản đóng gói với stub `vscode`): cần cài .vsix vào VS Code và thử bằng tay, nhất là webview với graph lớn.

## Từ phần skill cho agent

- CLI quét lại cả repo mỗi lần gọi (django: khoảng 11 s). Nên có cache trên đĩa (ngoài repo, ví dụ thư mục cache của người dùng) dùng lại file chưa đổi theo size + mtime, như extension đang làm trong bộ nhớ.
- MCP server bọc các lệnh search/extract/impact/changes để agent gọi như tool, giữ index trong bộ nhớ giữa các lần gọi (cần thêm dependency `@modelcontextprotocol/sdk`).

## Từ lần chạy thử trên repo thật (Gymini, 4.239 file)

- Gọi method qua instance được export (`export const authService = new AuthService()` rồi `authService.changePassword()` ở file khác) chưa nối được, kể cả với import tĩnh. Object literal (`export const authService = { changePassword() {} }`) thì đã nối được.
- Khớp mô tả (doc) với bản dịch nhiều từ: "mỗi ngày" -> `perday` không khớp chữ "per day" trong comment.
- Grammar TypeScript còn có thể báo lỗi với dạng khác chưa gặp; bản vá ở `parse/tsWorkarounds.ts` chỉ xử lý 3 dạng đã thấy. Khi có grammar mới hơn trong @vscode/tree-sitter-wasm thì thử bỏ bản vá.
- CLI cho phép truyền từ điển riêng của project (setting `codemap.dictionary` mới có trong extension).

## Từ đợt 10 (microservice)

- Consumer Kafka viết bằng code (kafkajs `consumer.subscribe({ topic })` + `consumer.run`, Python `KafkaConsumer('topic')`) chưa thành điểm vào `KAFKA topic`; mới có trigger Kafka từ serverless.yml/SAM.
- URL ghép từ hằng ở file khác (`const API = '/api'` import vào) chưa được thay giá trị; hiện coi là tiền tố không biết và chỉ so phần đuôi.

## Từ đợt 11–12 (ngôn ngữ mới)

- Swift chưa hỗ trợ: grammar Swift dựng sẵn trong `tree-sitter-wasms` làm V8 hết bộ nhớ khi nạp (sẽ làm sập extension host); gói `tree-sitter-swift` mới chỉ có `parser.c`, cần dựng WASM (tree-sitter CLI + bộ biên dịch WebAssembly) và thử lại trong runtime 0.25. Khi có grammar chạy được: adapter Swift (Vapor `app.get("x")`, Core Data, URLSession/Alamofire).
- Kotlin: route kiểu hàm của Spring WebFlux (`router { GET("/x", h::get) }`, `coRouter`) và Ktor type-safe routing (`get<Articles> { }`) chưa thành route.
- Dart: endpoint Serverpod (`class XEndpoint extends Endpoint`) chưa thành điểm vào; cú pháp Dart 3.8 (`?x` trong collection) làm grammar báo lỗi cục bộ.
- C++: kiểu field khai báo ở header không có khi method được định nghĩa ở file `.cpp` (`A::f`), nên lời gọi qua field chỉ được nối suy đoán. Có thể ghép field của class từ header được `#include` ở bước resolver.

## Từ đợt chuẩn bị phát hành

- Giao diện tiếng Anh: lệnh và setting qua `package.nls.json` / `package.nls.vi.json`, chuỗi trong webview và thông báo của extension qua `vscode.l10n`, CLI in tiếng Anh khi `LANG` không phải `vi`. Hiện README tiếng Anh phải giải nghĩa tên lệnh tiếng Việt.
- Ý tưởng cho bản trả phí hoặc GitHub Action (chỉ làm khi đã có người dùng): so sánh bản đồ giữa hai commit/nhánh (PR này đổi những luồng nào) và bình luận vào pull request; xuất sơ đồ kiến trúc ra Markdown/Mermaid/PDF; quy tắc kiến trúc (ví dụ controller không gọi thẳng DB) và báo vi phạm.
- GIF demo cho README và trang Marketplace.
