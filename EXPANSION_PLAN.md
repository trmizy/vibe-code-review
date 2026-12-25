# Kế hoạch mở rộng: kiến trúc, ngôn ngữ, cơ sở dữ liệu

Yêu cầu: hỗ trợ MVC, microservice, serverless, monolith, thêm ngôn ngữ và các loại DB. "Mọi ngôn ngữ" không có điểm dừng, nên phạm vi được chốt thành danh sách dưới đây. Mỗi đợt kết thúc bằng build + lint + test, có fixture và test riêng, commit và push.

Nguyên tắc giữ nguyên từ CODEMAP_PLAN.md:
- Chỉ đọc tĩnh, không chạy code.
- Cạnh không chắc thì đánh dấu `inferred`; thiếu liên kết tốt hơn nối sai.
- Không thêm dependency khi chưa nêu lý do.

## Đợt 8: framework và serverless cho TS/JS/Python (xong)

"Route" được hiểu rộng thành **điểm vào**: HTTP route, trigger serverless, consumer của queue.

- NestJS: `@Controller('x')` + `@Get(':id')`...; service inject qua constructor (`constructor(private svc: Svc)`).
- Next.js: `pages/api/**` và `app/**/route.ts` (route theo đường dẫn file).
- Django: `urlpatterns` (`path`, `re_path`, `include`), class-based view `.as_view()`, Django REST Framework `router.register`.
- Serverless:
  - `serverless.yml` (functions, events http/httpApi/sqs/sns/s3/schedule);
  - AWS SAM `template.yaml`;
  - Vercel `api/`, Netlify `netlify/functions/`;
  - Firebase Functions (`onRequest`, `onCall`, trigger Firestore/PubSub).

## Đợt 9: các loại DB (xong)

Bảng và collection đều là nút `table`. Nguồn định nghĩa được ghi trong `doc`.

- SQL trong chuỗi: đã có. Chạy được với mọi hệ (PostgreSQL, MySQL, SQLite, SQL Server, Oracle, CQL của Cassandra).
- TS/JS:
  - TypeORM (`@Entity`, repository);
  - Sequelize (`define`, `Model.init`);
  - Drizzle (`pgTable`/`mysqlTable`/`sqliteTable`);
  - Knex (`knex('t')`);
  - Mongoose (`model('User')`);
  - MongoDB driver (`db.collection('x')`);
  - Supabase (`from('x')`);
  - Firestore (`collection('x')`);
  - DynamoDB (`TableName`);
  - Prisma: đã có.
- Python:
  - Django ORM, SQLAlchemy: đã có;
  - SQLModel, Peewee, Tortoise;
  - PyMongo/Motor (`db.x`, `db['x']`);
  - boto3 DynamoDB (`Table('x')`);
  - Firestore.
- Redis: không có khái niệm bảng, nên chỉ ghi nhận "dùng Redis" nếu cần. Để sau.

## Đợt 10: microservice (xong)

Đã làm: HTTP client TS/JS và Python, NestJS ClientProxy, BullMQ (producer + Worker + `@Processor`), RabbitMQ (amqplib, pika), Kafka producer, SQS/SNS (AWS SDK v3), Pub/Sub, Celery `.delay`. Khớp chạy trên toàn repo nên service khác thư mục vẫn nối được. Chưa làm: Angular `HttpClient` qua biến thành viên tên khác (`this.http` thì có), consumer Kafka viết bằng code (ghi ở BACKLOG).

- Nối lời gọi HTTP phía client (`fetch`, `axios`, `got`, `ky`, `requests`, `httpx`, `HttpClient`) có đường dẫn literal với route khớp path. Đánh dấu `inferred`.
- Nối producer và consumer của queue/topic theo tên literal (SQS, SNS, Kafka, RabbitMQ, BullMQ, Celery). Đánh dấu `inferred`.
- Nhiều service trong một repo (monorepo) và nhiều thư mục gốc (multi-root) đều được nối chéo.

## Đợt 11: ngôn ngữ có sẵn grammar trong `@vscode/tree-sitter-wasm` (không cần dependency mới) (xong)

Đã làm đủ 7 ngôn ngữ trong bảng. C/C++ có thêm route cpp-httplib và Crow. Đã thử trên repo thật: gothinkster realworld (Go, Rust axum, Laravel, Rails), spring-petclinic, eShopOnWeb, Crow, redis.

| Ngôn ngữ | Framework web | ORM / DB |
|---|---|---|
| Go | net/http, Gin, Echo, Fiber, Chi | GORM, database/sql (SQL chuỗi), sqlx |
| Java | Spring MVC/Boot, JAX-RS | JPA/Hibernate (`@Entity`, `@Table`), Spring Data repository |
| C# | ASP.NET Core (controller, minimal API) | Entity Framework (`DbSet<T>`, `[Table]`) |
| PHP | Laravel, Symfony | Eloquent, Doctrine |
| Ruby | Rails (`routes.rb`), Sinatra | ActiveRecord |
| Rust | Axum, Actix, Rocket | Diesel, SQLx |
| C/C++ | (không có framework web phổ biến) | SQL chuỗi |

Mỗi ngôn ngữ cần:
- adapter lấy symbol, lời gọi và import;
- cách tìm module (go.mod, package Java, namespace C#, PSR-4, require Ruby, mod Rust);
- phạm vi "cùng package".

## Đợt 12: Kotlin, Swift, Dart (xong)

Grammar Kotlin và Dart lấy từ gói `tree-sitter-wasms@0.1.13` (Unlicense, chỉ là file WASM dựng sẵn, không có script cài đặt). Đã thử nạp bằng runtime tree-sitter 0.25.1 của `@vscode/tree-sitter-wasm`: cả hai chạy được, parse lặp 20 lần trên repo thật không lỗi bộ nhớ. Gói Kotlin mới hơn (`@tree-sitter-grammars/tree-sitter-kotlin`) parse sai annotation class (ra node ERROR) và có script `node-gyp-build` khi cài, nên không dùng.

Swift: grammar Swift trong `tree-sitter-wasms` làm V8 hết bộ nhớ khi biên dịch ("Fatal process out of memory: Zone"), sẽ làm sập extension host. Gói `tree-sitter-swift@0.7.1` chỉ có mã C, nên grammar được dựng riêng bằng `tree-sitter-cli@0.25.10` (emscripten qua Docker) và để trong repo (`packages/core/grammars/`, script `packages/core/scripts/build-swift-grammar.mjs`). Scanner của grammar dùng `1UL << n` / `1 << n` với n tới 40, sai trên WASM 32-bit, nên có bản vá `1ULL`. Trước khi parse, adapter vá các cú pháp Swift 5.9–6.2 mà grammar không hiểu (giữ độ dài): trên mã nguồn Vapor (305 file) số file lỗi cú pháp giảm từ 188 xuống 17, thời gian parse từ 9,8 s xuống 2,5 s (file lỗi parse chậm hơn khoảng 17 lần).

Đã thử Swift trên: Vapor (50 route trong ví dụ), SteamPress (27 route, tiền tố qua hai tầng `register(collection:)`, hằng đường dẫn), một app RealWorld Vapor (bảng Fluent và SQL đúng; route ở app này dựng từ mảng dữ liệu lúc chạy nên không thấy, là giới hạn của phân tích tĩnh).

Đã thử trên repo thật: kotlin-spring-realworld (19 route, 4 bảng), kotlin-ktor-realworld (19 route Ktor, bảng Exposed), dart-lang/shelf (route shelf_router, `mount`, `@Route.mount`).

Gói hiện tại không có grammar cho ba ngôn ngữ này, nên cần thêm file WASM grammar (dependency mới). Trước khi làm phải kiểm tra tương thích ABI với runtime tree-sitter đang dùng và kiểm tra giấy phép.

## Ảnh hưởng tới gói .vsix

Mỗi grammar thêm vào làm tăng kích thước: C# khoảng 5 MB, C++ khoảng 5,4 MB, PHP khoảng 1 MB. Bản .vsix sẽ tăng từ khoảng 0,6 MB lên khoảng 6–8 MB (đã nén). Grammar chỉ được nạp khi repo có file của ngôn ngữ đó. Thực tế sau đợt 11 (có đủ grammar Go, Java, C#, PHP, Ruby, Rust, C++): bản .vsix nặng 1,78 MB; sau đợt 12 (thêm Kotlin, Dart) là 2,21 MB; thêm Swift là 2,52 MB.
