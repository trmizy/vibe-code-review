# CodeMap: Code Graph & AI Context

CodeMap draws your whole repository as one map: folders, files, functions, API routes and database tables. Click a function to see who calls it and what it calls, search in plain English or Vietnamese, extract exact code context to paste into an AI, see what a change would break, and review what an AI agent just touched.

Everything runs on your machine: no server, no account, no AI calls. The one thing that can leave it is an error report about CodeMap itself, and only if you say yes ([details](#your-code-stays-on-your-machine)).

[Tiếng Việt](README.vi.md)

![CodeMap: search a function, see what a change would break, then review what an AI agent just changed](media/demo.gif)

The interface is in English or Vietnamese: it follows VS Code's display language, or set `codemap.language` to `en` or `vi`.

## Install

- **VS Code:** search for "CodeMap: Code Graph & AI Context" in the Extensions view, or open it on the [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=trmizy.codemap-ai-context).
- **Cursor, Windsurf, VSCodium:** install it from [Open VSX](https://open-vsx.org/extension/trmizy/codemap-ai-context), or use the `.vsix` from GitHub Releases below.
- **Manual:** download the `.vsix` from [GitHub Releases](https://github.com/trmizy/vibe-code-review/releases), then in the Extensions view click `...` and choose **Install from VSIX...**.

Open a project folder, press `Ctrl+Shift+P` and run **CodeMap: Open Map**.

The first scan reads the whole repository (a few hundred files take under a second, a few thousand take a few seconds). After that only changed files are re-read, and the map updates when you save. Requires VS Code 1.90+. The "Recently changed" view needs `git`.

## Five things you can do

### 1. Explore the map

- Scroll to zoom, drag to pan, or use the zoom buttons in the bottom-right corner (zoom in, zoom out, fit everything, up one level). Press `0` to fit everything.
- Click a box to see its details: callers (orange lines), callees (blue lines), tables it reads or writes, and its tests. A solid line is a **certain** link; a dashed line is an **inferred** one.
- Double-click a folder or file to zoom into it. Double-click a function, API or table, or press `Enter`, to open the code at that line.
- The path above the details (for example `src / app / routes`) is clickable: each part jumps up to that level. After jumping to a caller or callee, **Back to …** at the top of the details (or `Backspace`) takes you back.
- In the editor, right-click and choose **CodeMap: Reveal in Map** (`Ctrl+Alt+M`) to jump to the function under the cursor.

### 2. Search

- The search box sits on top of the map. Press `/` or `Ctrl+F` in the map, or run **CodeMap: Search** (`Ctrl+Alt+F`).
- Type a function name, a route path, a table name, or a description in English or Vietnamese (with or without accents): `change password`, `POST /orders`, `đăng nhập`, `hoan tien`.
- Filters: All, API, DB tables, Functions, Most used. Arrow keys select, `Enter` jumps, `Esc` clears.
- Add your own Vietnamese → English terms with the `codemap.dictionary` setting:

  ```json
  "codemap.dictionary": { "chuyển khoản": ["transfer", "bank"] }
  ```

![Searching in Vietnamese finds createArticle](media/screenshots/search.png)

### 3. Extract context for AI

- Click **Extract** in the details panel or on a search result, press `E`, or right-click in the editor and choose **CodeMap: Extract**.
- Choose the scope: just this item, plus the code it calls directly (default), or plus every dependency in the repository. Callers and table schemas can be toggled.
- Two presets: **For AI** (starts with an empty request line for you to fill in) and **For a reviewer** (summary of links first, code last).
- Code is copied verbatim, including unsaved editor changes. The dialog shows line count and an **estimated** token count, and warns about strings that look like secrets before you copy or save.

![Extract dialog with the For AI preset](media/screenshots/extract.png)

### 4. Impact and directions

- **Impact** (`I` in the details panel): counts the API routes, code locations and tests that depend on an item, colors the map by distance, and shows the call chain for each one. Anything reachable only through inferred links is listed separately.
- **Directions**: pick a start, pick an end, and CodeMap numbers each hop on the map with the line of code that proves it. You can extract the whole path. If there is no path, it says so and tries the reverse direction.

![Impact of changing createArticle](media/screenshots/impact.png)

### 5. Recently changed (review after an AI edit)

Run **CodeMap: Recent Changes (vs HEAD)**, or click **Recent changes** in the map toolbar. CodeMap compares the working tree with `HEAD`, including untracked files, and shows:

- which functions were touched, grouped by file, so you can spot edits outside the requested scope;
- functions that were deleted or renamed but are still called somewhere (with the exact line);
- API routes worth re-testing and tests worth running;
- other affected code.

![Recent changes: a deleted function that is still called, and the API to retest](media/screenshots/changes.png)

## Supported languages and frameworks

| Language | What CodeMap reads |
|---|---|
| TypeScript, TSX, JavaScript, JSX | functions, classes, methods, imports/exports, `require`, `import()`; Express-style routes (Express, Fastify, Koa Router, Hono, Polka, including `app.use('/api', router)` across files), NestJS (`@Controller` + `@Get`, `@MessagePattern`, GraphQL resolvers), file-based routes (Next.js pages and app router, SvelteKit, Nuxt, Vercel, Netlify), Firebase Functions, JSX components |
| Python | functions, classes, imports; Flask and FastAPI routes (including blueprints and `include_router` across files), Django `urlpatterns` (nested `include`, class-based views, DRF routers); SQLAlchemy, SQLModel, Django ORM, Flask-SQLAlchemy |
| Go | functions, methods across files of a package, structs/interfaces, module imports; net/http (including `"GET /x"` patterns), Gin, Echo, Fiber, Chi, gorilla/mux with route groups passed between functions; GORM; SQL in strings; outgoing `http.Get` |
| Java | classes, interfaces, enums, records, methods, constructors, packages and imports; Spring MVC/WebFlux, JAX-RS, Micronaut; Kafka/Rabbit/JMS/SQS listeners; JPA, Spring Data, MongoDB `@Document`, SQL in strings; RestTemplate, WebClient, Feign, MockMvc, Kafka and Rabbit templates |
| C# | classes, structs, interfaces, records, methods, properties, namespaces, partial classes; ASP.NET Core controllers and minimal APIs (`MapGet`, `MapGroup`), Azure Functions; EF Core, Dapper/ADO.NET SQL; `HttpClient` |
| PHP | classes, interfaces, traits, enums, functions, namespaces; Laravel routes (controllers, resources, groups, `routes/api.php`), Symfony `#[Route]`, Slim; Eloquent, `DB::table`, Doctrine, SQL in strings; Guzzle, `Http::get`; jobs |
| Ruby | nested modules and classes, methods, `include`, `before_action`; Rails `config/routes.rb` (nested `resources`, `member`/`collection`, `namespace`/`scope`), Sinatra; ActiveRecord, SQL in strings; HTTParty, RestClient, Faraday; jobs |
| Rust | functions, structs, enums, traits, `impl` methods across modules, module paths, `use crate::`/`super::`; Axum (`route`, `nest`, `merge`), Actix, Rocket; SQLx, Diesel, SeaORM; reqwest |
| Kotlin | classes, objects, companions, extension functions, packages; Spring, Ktor routing (including `fun Route.orders()` in other files); JPA, Spring Data, Room, Exposed, SQL in strings; RestTemplate, WebClient, Ktor client, Retrofit, Feign |
| Swift | structs, classes, enums, actors, protocols, `extension` (including in other files), methods, `init`; SwiftPM modules and `import`; Vapor routes (`app.get("a", ":id", use: h)`, `grouped`, `group { }`, `RouteCollection` + `register(collection:)`), Hummingbird; Fluent (`static let schema`, `X.query(on:)`, `x.save(on:)`), SwiftData (`@Model`, `@Query`, `modelContext.insert`), GRDB records, SQL in strings; URLSession, Alamofire, Vapor `client`, XCTVapor `app.test` |
| Dart, Flutter | classes, mixins, extensions, enums, constructors (named and factory), `import`/`part`; shelf_router (including `mount` and `@Route`), dart_frog; sqflite, drift, Floor, Firestore, SQL in strings; http, dio |
| C, C++ | functions, classes/structs, out-of-class method definitions (`void A::f()` in `.cpp`, class in a header), `#include "x.h"`; cpp-httplib, Crow; SQL in strings |
| Databases | SQL in strings for any engine, Prisma, TypeORM, MikroORM, Sequelize, Mongoose, Drizzle, Knex, Objection, MongoDB driver, Supabase, Firestore, DynamoDB, plus the Python ORMs above. Schemaless collections are detected where they are used |
| Microservices | HTTP calls with literal paths (`fetch`, `axios`, `requests`, `httpx`, and the clients above) are linked to the matching route in another service. Producers and consumers are linked by channel name: NestJS `ClientProxy`, BullMQ, RabbitMQ, Kafka, SQS/SNS, Pub/Sub, Celery. These links are **inferred** |
| Serverless | `serverless.yml` and AWS SAM `template.yaml`: every HTTP, queue, storage or schedule event becomes an entry point linked to its handler |

CodeMap skips files ignored by `.gitignore`, `node_modules`, Python virtual environments, build output, minified files, files over 600 KB, binaries and `.env` files.

## Limitations

- CodeMap reads code **statically**. It can miss calls made through string names, events, dependency injection, reflection, macros or generated code. Seeing no impact does **not** mean a change is safe.
- Cross-service links use literal paths and channel names only. URLs built at runtime, or calls matching more than three routes, are skipped.
- An **inferred** (dashed) link is created when exactly one function with that name exists in the same language and the same service, or when an HTTP/queue call matches a route. Check these before trusting them.
- Kotlin, Swift and Dart grammars lag slightly behind the newest syntax. CodeMap patches the most common Swift 5.9–6.2 constructs before parsing (`#if` inside type bodies, macros such as `#expect`, typed `throws`, `consuming`/`sending`), but some files may still report local syntax errors. Routes built from data at runtime (for example a loop over an array of path definitions) are not seen. AWS CDK and Terraform are not read.
- Token counts are estimates (characters ÷ 4). The secret warning uses common patterns and will not catch every key.
- In Restricted Mode, "Recently changed" is disabled because it runs `git`. Virtual workspaces are not supported.

## Your code stays on your machine

This is checked in the code, not just promised:

- The extension makes one kind of network request: an error report about CodeMap itself, sent only with your consent. The first time CodeMap fails in a session it asks (**Send**, **Always send**, **Don't send**, or **Show report** to read it first); the setting `codemap.errorReports` (`ask`, `always`, `never`) keeps your answer, and nothing is sent while VS Code telemetry is off. A report holds the CodeMap and VS Code versions, the platform, where the error happened (scan, extract, a command) and the error with folders, file names, keys and emails removed. Never code, file names or the workspace name. It goes to CodeMap's collector, which keeps no IP address. There is no other `fetch`, `http`, `https`, `net` or WebSocket in CodeMap's code.
- The map runs under a Content Security Policy of `default-src 'none'`, loads only the extension's own nonce-tagged script, and fetches nothing from the network.
- CodeMap only **reads** files and never runs your project's code. The only external program it calls is `git`, with read-only commands (`rev-parse`, `status`, `diff`, `cat-file`), run with `core.fsmonitor=false`, `--no-ext-diff`, `--no-textconv` and `GIT_OPTIONAL_LOCKS=0` so repository config cannot make git run other programs or write to the repository.
- The index cache lives in the storage folder VS Code gives the extension, never in your repository.
- Content leaves CodeMap only when you click Copy, Save or Open in new tab.

## Commands

| Command | Shortcut |
|---|---|
| CodeMap: Open Map | |
| CodeMap: Search | `Ctrl+Alt+F` (Mac: `Cmd+Alt+Shift+F`) |
| CodeMap: Recent Changes (vs HEAD) | |
| CodeMap: Reveal in Map | `Ctrl+Alt+M` (Mac: `Cmd+Alt+M`) |
| CodeMap: Extract | |

In Vietnamese the commands are named Mở bản đồ, Tìm, Vừa sửa (so với HEAD), Hiện trên bản đồ and Trích xuất.

| Setting | Meaning |
|---|---|
| `codemap.language` | `auto` (follow VS Code), `en` or `vi`. Also sets the language of extracts. |
| `codemap.dictionary` | Extra Vietnamese → English search terms. |

Keys inside the map: `+`/`-` zoom, arrows pan, `0` fit, `Enter` open code, `E` extract, `I` impact, `Backspace` or `Alt+←` back to the previous box, `/` search, `Esc` close.

## Use it from AI coding agents

The same engine ships as a command-line tool, so Claude Code, Codex, Cursor, Copilot and Gemini CLI can search the code, check impact before editing, and review their own changes. See the [project README](https://github.com/trmizy/vibe-code-review#use-it-from-ai-coding-agents).

## License

Copyright (C) 2026 trmizy. Licensed under the [GNU Affero General Public License v3.0](LICENSE). For use under different terms (for example inside a closed-source product), open an issue on GitHub to ask about a commercial license.

Bundled third-party components are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md); they are under the MIT license or the Unlicense.
