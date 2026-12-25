# Expansion plan: architectures, languages, databases

Goal: support MVC, microservices, serverless and monoliths, more languages, and more kinds of database. "Every language" has no end, so the scope is fixed to the list below. Each round ends with build + lint + test, its own fixtures and tests, a commit and a push.

Principles kept from CODEMAP_PLAN.md:
- Static reading only, never run code.
- Mark uncertain edges `inferred`; a missing link is better than a wrong one.
- Do not add a dependency without stating why.

## Round 8: frameworks and serverless for TS/JS/Python (done)

A "route" is read broadly as an **entry point**: an HTTP route, a serverless trigger, a queue consumer.

- NestJS: `@Controller('x')` + `@Get(':id')`...; services injected through the constructor (`constructor(private svc: Svc)`).
- Next.js: `pages/api/**` and `app/**/route.ts` (routes from the file path).
- Django: `urlpatterns` (`path`, `re_path`, `include`), class-based views `.as_view()`, Django REST Framework `router.register`.
- Serverless:
  - `serverless.yml` (functions, events http/httpApi/sqs/sns/s3/schedule);
  - AWS SAM `template.yaml`;
  - Vercel `api/`, Netlify `netlify/functions/`;
  - Firebase Functions (`onRequest`, `onCall`, Firestore/PubSub triggers).

## Round 9: kinds of database (done)

Tables and collections are both `table` nodes. Where the definition came from is recorded in `doc`.

- SQL in strings: already supported. Works for every engine (PostgreSQL, MySQL, SQLite, SQL Server, Oracle, Cassandra CQL).
- TS/JS:
  - TypeORM (`@Entity`, repositories);
  - Sequelize (`define`, `Model.init`);
  - Drizzle (`pgTable`/`mysqlTable`/`sqliteTable`);
  - Knex (`knex('t')`);
  - Mongoose (`model('User')`);
  - MongoDB driver (`db.collection('x')`);
  - Supabase (`from('x')`);
  - Firestore (`collection('x')`);
  - DynamoDB (`TableName`);
  - Prisma: already supported.
- Python:
  - Django ORM, SQLAlchemy: already supported;
  - SQLModel, Peewee, Tortoise;
  - PyMongo/Motor (`db.x`, `db['x']`);
  - boto3 DynamoDB (`Table('x')`);
  - Firestore.
- Redis: has no notion of tables, so at most record "uses Redis" if needed. Later.

## Round 10: microservices (done)

Done: HTTP clients for TS/JS and Python, NestJS ClientProxy, BullMQ (producer + Worker + `@Processor`), RabbitMQ (amqplib, pika), Kafka producers, SQS/SNS (AWS SDK v3), Pub/Sub, Celery `.delay`. Matching runs across the whole repository, so services in different folders are still linked. Not done: Angular `HttpClient` through a member with another name (`this.http` works), Kafka consumers written in code (in BACKLOG).

- Link client HTTP calls (`fetch`, `axios`, `got`, `ky`, `requests`, `httpx`, `HttpClient`) with literal paths to routes with a matching path. Marked `inferred`.
- Link queue/topic producers and consumers by literal name (SQS, SNS, Kafka, RabbitMQ, BullMQ, Celery). Marked `inferred`.
- Several services in one repository (monorepo) and several root folders (multi-root) are linked across.

## Round 11: languages with a grammar in `@vscode/tree-sitter-wasm` (no new dependency) (done)

All 7 languages in the table are done. C/C++ also get cpp-httplib and Crow routes. Tried on real repositories: gothinkster realworld (Go, Rust axum, Laravel, Rails), spring-petclinic, eShopOnWeb, Crow, redis.

| Language | Web frameworks | ORM / DB |
|---|---|---|
| Go | net/http, Gin, Echo, Fiber, Chi | GORM, database/sql (SQL strings), sqlx |
| Java | Spring MVC/Boot, JAX-RS | JPA/Hibernate (`@Entity`, `@Table`), Spring Data repositories |
| C# | ASP.NET Core (controllers, minimal APIs) | Entity Framework (`DbSet<T>`, `[Table]`) |
| PHP | Laravel, Symfony | Eloquent, Doctrine |
| Ruby | Rails (`routes.rb`), Sinatra | ActiveRecord |
| Rust | Axum, Actix, Rocket | Diesel, SQLx |
| C/C++ | (no common web framework) | SQL strings |

Each language needs:
- an adapter that extracts symbols, calls and imports;
- module resolution (go.mod, Java packages, C# namespaces, PSR-4, Ruby require, Rust mod);
- a "same package" scope.

## Round 12: Kotlin, Swift, Dart (done)

The Kotlin and Dart grammars come from the `tree-sitter-wasms@0.1.13` package (Unlicense, prebuilt WASM files only, no install script). Both were loaded with the tree-sitter 0.25.1 runtime from `@vscode/tree-sitter-wasm`: they work, and parsing a real repository 20 times in a row showed no memory errors. The newer Kotlin package (`@tree-sitter-grammars/tree-sitter-kotlin`) misparses annotation classes (ERROR nodes) and runs a `node-gyp-build` script on install, so it is not used.

Swift: the Swift grammar in `tree-sitter-wasms` makes V8 run out of memory while compiling ("Fatal process out of memory: Zone"), which would crash the extension host. The `tree-sitter-swift@0.7.1` package ships only C sources, so the grammar is built separately with `tree-sitter-cli@0.25.10` (emscripten through Docker) and kept in the repository (`packages/core/grammars/`, script `packages/core/scripts/build-swift-grammar.mjs`). The grammar's scanner uses `1UL << n` / `1 << n` with n up to 40, which is wrong on 32-bit WASM, so it is patched to `1ULL`. Before parsing, the adapter rewrites Swift 5.9–6.2 syntax the grammar does not understand (keeping lengths): on the Vapor sources (305 files) the number of files with syntax errors drops from 188 to 17, and parse time from 9.8 s to 2.5 s (files with errors parse about 17 times slower).

Swift was tried on: Vapor (50 routes in the examples), SteamPress (27 routes, prefixes through two levels of `register(collection:)`, path constants), a RealWorld Vapor app (Fluent tables and SQL correct; its routes are built from a runtime array, so they are invisible, a limit of static analysis).

Tried on real repositories: kotlin-spring-realworld (19 routes, 4 tables), kotlin-ktor-realworld (19 Ktor routes, Exposed tables), dart-lang/shelf (shelf_router routes, `mount`, `@Route.mount`).

The current package has no grammar for these three languages, so WASM grammar files (a new dependency) are needed. Before doing it, check ABI compatibility with the tree-sitter runtime in use, and check the licenses.

## Effect on the .vsix package

Each added grammar increases the size: C# about 5 MB, C++ about 5.4 MB, PHP about 1 MB. The .vsix would grow from about 0.6 MB to about 6–8 MB (compressed). A grammar is loaded only when the repository has files in that language. In practice after round 11 (with the Go, Java, C#, PHP, Ruby, Rust and C++ grammars) the .vsix is 1.78 MB; after round 12 (adding Kotlin and Dart) 2.21 MB; with Swift 2.52 MB.
