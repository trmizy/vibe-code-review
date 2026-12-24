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

## Đợt 12: Kotlin, Swift, Dart

Gói hiện tại không có grammar cho ba ngôn ngữ này, nên cần thêm file WASM grammar (dependency mới). Trước khi làm phải kiểm tra tương thích ABI với runtime tree-sitter đang dùng và kiểm tra giấy phép.

## Ảnh hưởng tới gói .vsix

Mỗi grammar thêm vào làm tăng kích thước: C# khoảng 5 MB, C++ khoảng 5,4 MB, PHP khoảng 1 MB. Bản .vsix sẽ tăng từ khoảng 0,6 MB lên khoảng 6–8 MB (đã nén). Grammar chỉ được nạp khi repo có file của ngôn ngữ đó. Thực tế sau đợt 11 (có đủ grammar Go, Java, C#, PHP, Ruby, Rust, C++): bản .vsix nặng 1,78 MB.
