# CodeMap: Google Maps cho source code

CodeMap vẽ cả repo thành một bản đồ: thư mục, file, hàm, API và bảng DB nằm chung một chỗ. Bạn tìm bằng tiếng Việt, bấm vào một hàm để thấy ai gọi nó và nó gọi gì, trích xuất code để dán cho AI, xem sửa một chỗ thì ảnh hưởng tới đâu, và xem AI vừa đụng vào những gì.

Mọi thứ chạy trên máy bạn: không server, không tài khoản, không gọi AI. Thứ duy nhất có thể rời máy là báo cáo lỗi của chính CodeMap, và chỉ khi bạn đồng ý ([chi tiết](#dữ-liệu-không-rời-máy)).

[English](README.md)

![CodeMap: tìm hàm, xem sửa thì ảnh hưởng gì, rồi xem AI vừa sửa những gì](media/demo.gif)

Giao diện có tiếng Việt và tiếng Anh: tự theo ngôn ngữ hiển thị của VS Code, hoặc đặt `codemap.language` thành `vi` hay `en`. Muốn luôn dùng tiếng Việt khi VS Code để tiếng Anh, đặt `"codemap.language": "vi"`.

## Cài đặt

- **VS Code:** tìm "CodeMap: Code Graph & AI Context" trong Extensions, hoặc mở trang [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=trmizy.codemap-ai-context).
- **Cursor, Windsurf, VSCodium:** dùng file `.vsix` ở GitHub Releases bên dưới (bản trên [Open VSX](https://open-vsx.org/extension/trmizy/codemap-ai-context) đang chờ duyệt).
- **Cài tay:** tải file `.vsix` ở [GitHub Releases](https://github.com/trmizy/vibe-code-review/releases), vào Extensions, bấm `...` rồi chọn **Install from VSIX...**.

Mở thư mục dự án, nhấn `Ctrl+Shift+P` và chạy **CodeMap: Mở bản đồ**.

Lần đầu CodeMap quét cả repo (repo vài trăm file mất dưới 1 giây, vài nghìn file mất vài giây). Những lần sau chỉ quét file đã đổi. Khi bạn lưu một file, bản đồ tự cập nhật.

Cần VS Code 1.90 trở lên. Tính năng "Vừa sửa" cần cài `git`.

## 5 thao tác chính

### 1. Xem bản đồ

- Cuộn chuột để zoom, kéo để di chuyển, hoặc dùng cụm nút ở góc dưới bên phải (phóng to, thu nhỏ, xem toàn bộ, lên một cấp). Phím `0` để xem toàn bộ.
- Bấm một ô để xem chi tiết: ai gọi nó (đường cam), nó gọi gì (đường xanh), bảng DB nó đọc/ghi, test của nó. Nét đứt là liên kết **suy đoán**, nét liền là **chắc chắn**.
- Bấm đúp vào thư mục hoặc file để zoom vào. Bấm đúp vào hàm, API hay bảng, hoặc nhấn `Enter`, để mở code đúng dòng.
- Đường dẫn phía trên bảng chi tiết (ví dụ `src / app / routes`) bấm được: mỗi phần đưa bạn lên đúng cấp đó. Sau khi bấm sang hàm gọi tới hoặc được gọi, nút **Quay lại …** trên đầu bảng chi tiết (hoặc phím `Backspace`) đưa bạn về ô vừa xem.
- Trong editor, chuột phải rồi chọn **CodeMap: Hiện trên bản đồ** (`Ctrl+Alt+M`) để bay tới hàm đang đặt con trỏ.

### 2. Tìm

- Ô tìm kiếm luôn nằm trên bản đồ. Nhấn `/` hoặc `Ctrl+F` trong bản đồ, hoặc chạy **CodeMap: Tìm** (`Ctrl+Alt+F`).
- Gõ tên hàm, đường dẫn API, tên bảng, hoặc tiếng Việt có dấu hay không dấu đều được: `đăng nhập`, `hoan tien`, `tạo đơn hàng`, `bảng sản phẩm`.
- Bộ lọc: Tất cả, API, Bảng DB, Hàm, Dùng nhiều nhất. Phím mũi tên để chọn, `Enter` để bay tới, `Esc` để xoá.
- Thêm từ điển riêng trong setting `codemap.dictionary`, ví dụ:

  ```json
  "codemap.dictionary": { "chuyển khoản": ["transfer", "bank"], "phiếu nhập": ["receipt", "grn"] }
  ```

### 3. Trích xuất cho AI

- Bấm **Trích xuất** ở bảng chi tiết hoặc trên kết quả tìm, nhấn phím `E`, hoặc chuột phải trong editor rồi chọn **CodeMap: Trích xuất**.
- Chọn phạm vi: chỉ đoạn này, kèm code nó gọi trực tiếp (mặc định), hoặc kèm toàn bộ phụ thuộc trong repo. Có thể bật hoặc tắt danh sách nơi gọi và schema bảng DB.
- Có hai preset: **Cho AI** (có sẵn dòng yêu cầu để trống ở đầu) và **Cho sếp** (tóm tắt liên kết trước, code để cuối).
- Code được lấy nguyên văn, kể cả phần chưa lưu trong editor. Hộp trích xuất hiện số dòng và số token **ước lượng**, và cảnh báo nếu thấy chuỗi giống khóa bí mật trước khi sao chép hoặc lưu.
- Hành động: Sao chép, Lưu file `.md`, Mở trong tab mới.

### 4. Sửa thì ảnh hưởng gì, và chỉ đường

- Ở bảng chi tiết, bấm **Sửa thì ảnh hưởng gì** (phím `I`): CodeMap đếm số API, số nơi trong code và số test phụ thuộc vào mục đó. Bản đồ tô màu theo khoảng cách, và mỗi mục ghi rõ đi qua những hàm nào. Phần chỉ tới được qua liên kết suy đoán được tách riêng.
- **Chỉ đường**: bấm **Chỉ đường từ đây** ở điểm đầu, chọn điểm cuối, rồi bấm **Chỉ đường tới đây**. Bản đồ đánh số từng chặng, mỗi chặng có dòng code chứng minh. Bạn có thể trích xuất cả đường đi. Nếu không có đường, CodeMap nói rõ và thử chiều ngược lại.

### 5. Vừa sửa (xem sau mỗi lần AI viết code)

Bấm **Vừa sửa** trên thanh công cụ hoặc chạy **CodeMap: Vừa sửa (so với HEAD)**. CodeMap so code hiện tại với commit HEAD, tính cả file mới chưa track, và cho biết:

- AI đã đụng những hàm nào, gom theo file, để bạn thấy chỗ nào nằm ngoài phạm vi yêu cầu.
- Hàm bị xoá hoặc đổi tên mà vẫn còn nơi gọi tới (chỉ đúng dòng).
- API nên thử lại và test nên chạy.
- Code khác bị ảnh hưởng.

## Ngôn ngữ hỗ trợ

| Ngôn ngữ | Đọc được |
|---|---|
| TypeScript, TSX, JavaScript, JSX | hàm, class, method, import/export, `require`, `import()`, route kiểu Express (Express, Fastify, Koa Router, Hono, Polka, kể cả `app.use('/api', router)` ở file khác), NestJS (`@Controller` + `@Get`..., `@MessagePattern`, GraphQL `@Query`/`@Mutation`), route theo thư mục (Next.js pages/api và app router, SvelteKit, Nuxt, Vercel, Netlify), Firebase Functions, middleware, decorator, JSX component, Prisma client |
| Python | hàm, class, import, route Flask/FastAPI (kể cả `register_blueprint`, `include_router` ở file khác), Django `urlpatterns` (`include` nhiều tầng, class-based view, router Django REST Framework), decorator, ORM SQLAlchemy/SQLModel/Django/Flask-SQLAlchemy |
| Go | hàm, method (kể cả method ở file khác cùng package), struct/interface, import theo module path, route net/http (cả mẫu `"GET /x"`), Gin, Echo, Fiber, Chi, gorilla/mux, kể cả nhóm `r.Group("/api")` truyền sang hàm khác; GORM (model, `TableName()`, `db.Find(&x)`), SQL trong chuỗi; `http.Get`/`http.NewRequest` tới service khác |
| Java | class/interface/enum/record, method, constructor, package + import (kể cả `import x.*`, `import static`), kiểu field/biến; route Spring MVC/WebFlux (`@RequestMapping` + `@GetMapping`...), JAX-RS, Micronaut; `@KafkaListener`, `@RabbitListener`, `@JmsListener`, `@SqsListener`; JPA `@Entity`/`@Table`, Spring Data repository, MongoDB `@Document`, SQL trong chuỗi; RestTemplate, WebClient, Feign, MockMvc, KafkaTemplate, RabbitTemplate |
| C# | class/struct/interface/record, method, constructor, property, namespace + `using`, partial class; route ASP.NET Core controller (`[Route("api/[controller]")]` + `[HttpGet]`...), minimal API (`MapGet`, `MapGroup`), Azure Functions (HTTP, Queue, Service Bus, Timer); EF Core (`DbSet<T>`, `[Table]`, `db.Orders.Where(...)`, `Set<T>()`), SQL trong chuỗi (Dapper, ADO.NET); `HttpClient` |
| PHP | class/interface/trait/enum, method, hàm, namespace + `use`; route Laravel (`Route::get`, `[C::class, 'm']`, `'C@m'`, `resource`/`apiResource`, nhóm `prefix`/`namespace`, `routes/api.php` có `/api`), Symfony (`#[Route]`, `@Route`), Slim; Eloquent (model, `$table`, `Order::where()->get()`), `DB::table`, Doctrine (entity, repository), SQL trong chuỗi; Guzzle, `Http::get`; Job `dispatch()` -> `handle()` |
| Ruby | module/class lồng nhau, method, `include`, `before_action`; route Rails `config/routes.rb` (`resources`/`resource` lồng nhau, `only`/`except`/`param`, `member`/`collection`, `namespace`/`scope`, `get 'x', to: 'c#a'`, `root`), Sinatra; ActiveRecord (model, `self.table_name`, `Order.where(...)`), SQL trong chuỗi; HTTParty, RestClient, Faraday, request spec; job `perform_later` -> `perform` |
| Rust | hàm, struct/enum/trait, method trong `impl` (kể cả ở module khác), module theo đường dẫn file, `use crate::`/`super::`/`self::`, `mod x;`; route Axum (`route`, `nest`, `merge`), Actix (`#[get]`, `web::scope().service()`, `.route(..., web::get().to(h))`), Rocket (`mount`, `routes!`); SQLx (`query!`...), Diesel (`table!`, `orders::table`), SeaORM; reqwest |
| Kotlin | class/interface/object/companion, hàm (kể cả hàm mở rộng `fun Route.x()`), package + import, kiểu field/tham số; route Spring (như Java), Ktor (`routing { route("/api") { get("/x") { } } }`, kể cả gọi sang `fun Route.orders()` ở file khác); JPA, Spring Data repository, Room (`@Entity`, `@Dao` + `@Query`/`@Insert`), Exposed (`object Users : Table("users")`), SQL trong chuỗi; RestTemplate, WebClient, Ktor client, Retrofit, Feign |
| Swift | struct/class/enum/actor/protocol, `extension` (kể cả ở file khác), method, `init`; module SwiftPM và `import`; route Vapor (`app.get("a", ":id", use: h)`, `grouped`, `group { }`, `RouteCollection` + `register(collection:)`), Hummingbird; Fluent (`static let schema`, `X.query(on:)`, `x.save(on:)`), SwiftData (`@Model`, `@Query`, `modelContext.insert`), GRDB, SQL trong chuỗi; URLSession, Alamofire, Vapor `client`, XCTVapor `app.test` |
| Dart, Flutter | class/mixin/extension/enum, hàm, method, constructor (kể cả `A.named`, `factory`), `import`/`part` (`package:app/x.dart` -> `lib/x.dart`); route shelf_router (`router.get('/x', h)`, `mount`, `@Route.get`, `@Route.mount`), dart_frog (`routes/**.dart` + `onRequest`); sqflite, drift, Floor, Firestore, SQL trong chuỗi; package http, dio |
| C, C++ | hàm, class/struct (kể cả template specialization), method trong class và định nghĩa ngoài class (`void A::f() {}` ở file `.cpp`, class ở header), constructor, `#include "x.h"` (tương đối hoặc theo thư mục include), namespace, kiểu field/biến, `new`, `->`; route cpp-httplib (`svr.Get("/x", h)`), Crow (`CROW_ROUTE`, `.methods(...)`, `CROW_BP_ROUTE`); SQL trong chuỗi |
| Cơ sở dữ liệu | SQL viết trong chuỗi (mọi hệ: PostgreSQL, MySQL, SQLite, SQL Server, Oracle...), Prisma, TypeORM/MikroORM, Sequelize, Mongoose (kể cả NestJS `@Schema`), Drizzle, Knex, Objection, MongoDB driver, Supabase, Firestore, DynamoDB; Python: Django ORM, SQLAlchemy/SQLModel, Peewee, Tortoise, PyMongo/Motor, Firestore, boto3 DynamoDB. Collection không có schema (MongoDB, Firestore, DynamoDB) được nhận theo nơi dùng |
| Microservice | Lời gọi HTTP phía client có đường dẫn literal (`fetch`, `axios`, `got`, `ky`, `$fetch`, client tên `api`/`http`/`client`, supertest; Python `requests`, `httpx`, test client) nối tới route khớp method + path. Producer và consumer nối theo tên: NestJS `ClientProxy.send/emit` -> `@MessagePattern`/`@EventPattern`, BullMQ `queue.add` -> `new Worker` / `@Processor`, RabbitMQ (amqplib, pika), Kafka producer -> trigger Kafka, SQS/SNS client -> trigger serverless, Pub/Sub. Celery `task.delay()` được tính là gọi tới task. Các liên kết này là **suy đoán** |
| Cấu hình serverless | `serverless.yml` (Serverless Framework) và `template.yaml` (AWS SAM): mỗi sự kiện HTTP, SQS, SNS, S3, lịch chạy... là một điểm vào nối tới hàm handler |
| SQL | `CREATE TABLE`, câu SQL trong chuỗi (chỉ nối tới bảng đã biết) |
| Prisma | `model`, `@@map` |

CodeMap tự bỏ qua thư mục và file theo `.gitignore`, `node_modules`, môi trường ảo Python, file build, file minified, file quá lớn (trên 600 KB), file nhị phân và `.env`.

## Giới hạn

- CodeMap **đọc code tĩnh**. Nó có thể bỏ sót lời gọi qua tên chuỗi, event, queue, dependency injection, reflection, hay code sinh ra lúc chạy. Không thấy ảnh hưởng **không** có nghĩa là sửa sẽ không làm hỏng gì.
- Một router được gắn ở nhiều tiền tố khác nhau: chỉ lấy tiền tố đầu tiên. Tiền tố toàn cục kiểu NestJS `app.setGlobalPrefix('api')` chưa được ghép.
- Nối microservice chỉ dùng đường dẫn và tên kênh viết literal. URL ghép từ biến lúc chạy, hoặc khớp với hơn 3 route, thì bỏ qua. Consumer Kafka viết bằng code (kafkajs `consumer.subscribe`) chưa thành điểm vào.
- Go, Java, C#, PHP, Ruby, Rust, C/C++: không theo dependency injection theo cấu hình, reflection, macro hay code sinh ra (Lombok, source generator, `method_missing`, macro Rust/C++). File C/C++ dùng macro dày đặc có thể bị lỗi cú pháp một phần; CodeMap vẫn đọc phần còn lại và báo lỗi. Method C++ định nghĩa ở file `.cpp` gọi qua field khai báo ở header chỉ được nối **suy đoán**.
- Kotlin, Swift, Dart: grammar cũ hơn ngôn ngữ một chút. Cú pháp Dart rất mới (phần tử `?x` trong collection, Dart 3.8) có thể gây lỗi cú pháp cục bộ. Với Swift, CodeMap vá trước các cú pháp Swift 5.9–6.2 hay gặp (`#if` giữa thân class, macro như `#expect`, `throws(E)`, `consuming`/`sending`), nhưng một số file vẫn có thể báo lỗi cú pháp cục bộ. Route dựng từ dữ liệu lúc chạy (vòng lặp qua mảng định nghĩa đường dẫn) không thấy được.
- Monorepo: bảng trùng tên khai báo ở nhiều service được tách thành nhiều node, tên hiện kèm service (`gym/audit_logs`). Lời gọi HTTP khớp nhiều route thì ưu tiên route viết cố định (`/sessions/no-show-reports` thắng `/sessions/:id`).
- AWS CDK và Terraform chưa được đọc: handler khai báo ở đó không hiện thành điểm vào.
- Liên kết **suy đoán** (nét đứt) được tạo khi chỉ có đúng một hàm trùng tên trong cùng ngôn ngữ và cùng service (thư mục có `package.json`, `go.mod`, `pom.xml`, `pyproject.toml`...), hoặc khi lời gọi HTTP/queue khớp route theo đường dẫn hay tên kênh. Hãy kiểm tra lại các liên kết này trước khi tin.
- Số token chỉ là ước lượng (số ký tự chia 4), không phải số thật của model nào.
- Cảnh báo khóa bí mật dựa trên mẫu chuỗi thường gặp. Nó không bắt được mọi loại khóa.
- Trong workspace chưa được tin cậy (Restricted Mode), "Vừa sửa" bị tắt vì cần chạy git. Các tính năng khác vẫn dùng được.
- Không hỗ trợ workspace ảo (ví dụ mở repo trực tiếp từ GitHub trên web).

## Dữ liệu không rời máy

Đây là điều đã kiểm tra trong code, không chỉ là lời hứa:

- Extension chỉ gọi mạng cho một việc: báo cáo lỗi của chính CodeMap, và chỉ khi bạn đồng ý. Lần đầu CodeMap gặp lỗi trong một phiên, nó hỏi (**Gửi**, **Luôn gửi**, **Không gửi nữa**, hoặc **Xem nội dung** để đọc trước); setting `codemap.errorReports` (`ask`, `always`, `never`) giữ lựa chọn của bạn, và không gửi gì khi telemetry của VS Code đang tắt. Báo cáo gồm phiên bản CodeMap và VS Code, hệ điều hành, chỗ xảy ra lỗi (quét, trích xuất, một lệnh) và lỗi đã xoá thư mục, tên file, key và email. Không bao giờ có code, tên file hay tên workspace. Báo cáo gửi tới collector của CodeMap, nơi không lưu địa chỉ IP. Ngoài ra không có `fetch`, `http`, `https`, `net` hay WebSocket nào khác trong code của CodeMap.
- Giao diện bản đồ chạy với Content Security Policy `default-src 'none'`: chỉ chạy script của chính extension (có nonce), không tải gì từ mạng.
- CodeMap chỉ **đọc** file trong repo và không bao giờ chạy code của dự án. Chương trình ngoài duy nhất nó gọi là `git`, và chỉ với các lệnh đọc (`rev-parse`, `status`, `diff`, `cat-file`). Các lệnh này chạy với `core.fsmonitor=false`, `--no-ext-diff`, `--no-textconv` và `GIT_OPTIONAL_LOCKS=0`, để cấu hình của repo không thể khiến git chạy chương trình khác hay ghi vào repo.
- Cache chỉ mục nằm trong thư mục lưu trữ riêng của extension mà VS Code cấp, không ghi vào repo của bạn.
- Nội dung chỉ rời khỏi CodeMap khi chính bạn bấm Sao chép (vào clipboard), Lưu (vào file bạn chọn) hoặc Mở tab mới.

## Lệnh

| Lệnh | Phím tắt |
|---|---|
| CodeMap: Mở bản đồ | |
| CodeMap: Tìm | `Ctrl+Alt+F` (Mac: `Cmd+Alt+Shift+F`) |
| CodeMap: Vừa sửa (so với HEAD) | |
| CodeMap: Hiện trên bản đồ | `Ctrl+Alt+M` (Mac: `Cmd+Alt+M`) |
| CodeMap: Trích xuất | |

Khi giao diện là tiếng Anh, các lệnh tên là Open Map, Search, Recent Changes (vs HEAD), Reveal in Map và Extract.

| Setting | Ý nghĩa |
|---|---|
| `codemap.language` | `auto` (theo VS Code), `vi` hoặc `en`. Đổi cả ngôn ngữ của nội dung trích xuất. |
| `codemap.dictionary` | Thêm từ Việt → Anh cho ô tìm kiếm. |

Phím trong bản đồ: `+` và `-` để zoom, mũi tên để di chuyển, `0` để xem toàn bộ, `Enter` để mở code, `E` để trích xuất, `I` để xem ảnh hưởng, `Backspace` hoặc `Alt+←` để quay lại ô vừa xem, `/` để tìm, `Esc` để đóng.

## Giấy phép

Copyright (C) 2026 trmizy. Phát hành theo [GNU Affero General Public License v3.0](LICENSE). Muốn dùng theo điều khoản khác (ví dụ trong sản phẩm đóng mã nguồn), hãy mở issue trên GitHub để hỏi về giấy phép thương mại.

Thành phần bên thứ ba đi kèm: xem [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Tất cả theo giấy phép MIT hoặc Unlicense.
