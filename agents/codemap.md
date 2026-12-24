# CodeMap: bản đồ code cho agent

CodeMap đọc tĩnh repo (TypeScript, JavaScript, Python, Go, Java, C#, PHP, Ruby, Rust, C, C++, Kotlin, Dart) và dựng đồ thị: hàm, class, API route, bảng DB, và các cạnh gọi / import / xử lý route / đọc-ghi bảng / test. Nó chỉ đọc file, không chạy code trong repo, không gửi gì ra mạng.

Lệnh gọi CLI (cần Node 18+):

```sh
{{CLI}} <lệnh> <repo> ...
```

`<repo>` là thư mục gốc của project (thường là `.`). Mỗi lần gọi quét lại cả repo: repo khoảng 100 file mất dưới nửa giây, repo khoảng 3000 file mất cỡ 11 giây. Vì vậy hãy gom câu hỏi lại, đừng gọi lặp vô ích.

Mỗi lệnh in ra stderr thời gian quét và, nếu có, số file bị lỗi cú pháp. Khi có dòng "Lưu ý: N file có lỗi cú pháp", kết quả có thể thiếu phần code trong các file đó: chạy `inspect` để xem file nào, và đừng kết luận "không có" chỉ dựa vào CodeMap.

## Khi nào dùng

- Cần tìm nơi một tính năng được cài đặt, nhất là khi chỉ biết mô tả ("đổi mật khẩu", "tính tổng đơn hàng", "API tạo đơn"): dùng `search` trước khi grep mò.
- Trước khi sửa một hàm, API hay bảng: dùng `impact` để biết API, code và test nào bị ảnh hưởng.
- Cần ngữ cảnh để hiểu hay sửa một hàm: dùng `extract`, nó cho code nguyên văn kèm nơi gọi, API liên quan và bảng DB.
- Trước khi kết thúc một thay đổi, hoặc khi review thay đổi chưa commit: dùng `changes` để biết hàm nào đã sửa, hàm bị xoá mà còn bị gọi, API nên thử lại và test nên chạy.

Không cần dùng khi đã biết chính xác file và dòng cần sửa, hoặc với ngôn ngữ ngoài TS/JS/Python.

## Lệnh

### search: tìm hàm, API, bảng

```sh
{{CLI}} search . đổi mật khẩu --json
{{CLI}} search . POST /orders --filter api --json
{{CLI}} search . users --filter table --json
```

Tìm được bằng tiếng Việt có dấu hoặc không dấu, tiếng Anh, tên hàm, đường dẫn route. Từ khóa ngắn, đúng tên trong code (`rate limit ai`, `changePassword`) cho kết quả chắc hơn câu mô tả dài; nếu câu mô tả ra ít kết quả, thử lại bằng từ khóa tiếng Anh. `--filter`: `all` (mặc định), `api`, `table`, `function`, `popular`. `--limit N` (mặc định 10).

Mỗi kết quả có `id`, `kind`, `name`, `file`, `line`, `match`, `score`, `usage` (số nơi dùng); route có thêm `handler` (id hàm xử lý). Dùng `id` cho các lệnh sau. Kết quả `match: "code"` hay `"doc"` có điểm thấp, chỉ là gợi ý: hãy mở file kiểm tra.

### impact: sửa cái này thì ảnh hưởng gì

```sh
{{CLI}} impact . "function:src/services/orderService.ts#calculateTotal" --json
```

Nhận `id` hoặc từ khóa (từ khóa thì lấy kết quả tìm đầu tiên, tên đã chọn in ra stderr). Kết quả:

- `certain`: chuỗi phụ thuộc dựa trên cạnh chắc chắn. Mỗi mục có `category` (`api`, `test`, `code`), `depth` và `chain` (đường đi từ mục đó tới đích).
- `inferred`: chỉ tới được qua cạnh suy đoán (khớp theo tên hàm, hoặc lời gọi HTTP/queue khớp route theo đường dẫn/tên kênh, kể cả từ service khác trong repo). Cần đọc code để xác nhận.
- `limits`: giới hạn của phân tích tĩnh.

### extract: lấy ngữ cảnh code

```sh
{{CLI}} extract . "function:src/services/orderService.ts#calculateTotal" --preset ai --scope direct
```

In Markdown ra stdout: code nguyên văn của hàm, nơi gọi nó, hàm nó gọi, API route và bảng DB liên quan. `--scope self|direct|all` (mặc định `direct`). `--preset ai` gọn cho agent. `--no-callers` và `--no-schema` bỏ bớt phần đó. Nếu có chỗ trông giống khóa bí mật, CLI cảnh báo trên stderr: đừng chép giá trị đó vào câu trả lời. Nếu cần ghi ra file bằng `--out`, ghi vào thư mục tạm, không ghi vào repo.

### changes: thay đổi so với git HEAD

```sh
{{CLI}} changes . --json
```

JSON gồm:

- `status`: `ok`, `not-git`, `git-missing` hoặc `error` (kèm `message`).
- `files`: file đổi. `changed`: id các mục bị sửa (`modified`) hay thêm (`added`).
- `deleted`: hàm bị xoá hoặc đổi tên (id theo bản HEAD). `stillCalledBy` không rỗng nghĩa là code hiện tại vẫn còn gọi tên cũ tại `file:line`: gần như chắc chắn là lỗi cần sửa.
- `impact`: giống `impact` ở trên, tính cho mọi mục trong `changed`. Mục `category: "api"` là API nên thử lại, `"test"` là test nên chạy.

Cần `git`. Repo chưa có commit thì mọi file coi là mới (`noCommits: true`).

### inspect: thống kê

```sh
{{CLI}} inspect .
```

Số file, nút, cạnh, lỗi parse. Dùng khi muốn biết bản đồ có đủ tin cậy cho repo này không.

## Cách id được viết

Bảng/collection DB là `table:<tên>` (SQL, ORM, MongoDB, Firestore, DynamoDB...). Mọi id khác có dạng `<kind>:<file>#<tên đầy đủ>`, ví dụ `function:src/a.ts#calc`, `method:src/s.ts#OrderService.create`, `route:src/api.ts#POST /orders`. Ngoài ra có `file:<đường dẫn>`, `folder:<thư mục>`, `table:<tên bảng>`. Hãy chép id từ kết quả `search`, đừng tự đoán.

## Giới hạn, cần nói rõ khi báo lại

- Đây là phân tích tĩnh. Lời gọi qua tên chuỗi, event, queue, dependency injection, reflection hay code sinh lúc chạy có thể bị bỏ sót. Không thấy ảnh hưởng không có nghĩa là an toàn.
- "Route" là điểm vào: API HTTP (Express/Fastify/Koa/Hono, NestJS, Next.js, SvelteKit, Nuxt, Vercel, Netlify, Flask, FastAPI, Django/DRF), message/event NestJS, GraphQL, và trigger serverless (`SQS ...`, `SCHEDULE ...`, `FIRESTORE ...` từ serverless.yml, SAM, Firebase Functions). Đường dẫn đã ghép tiền tố gắn ở file khác (`app.use('/api', r)`, `include(...)`).
- Consumer queue (`QUEUE emails` từ BullMQ Worker/`@Processor`, RabbitMQ consume) cũng là route. Lời gọi `fetch`/`axios`/`requests`... với đường dẫn literal, `ClientProxy.send`, `queue.add`, Kafka/SQS/SNS producer được nối `inferred` tới route khớp.
- Cạnh `inferred` là đoán, có thể sai. Khi kết luận dựa vào nó, hãy đọc code để xác nhận.
- Luôn mở file tại `file:line` để kiểm tra trước khi sửa. CodeMap giúp tìm đúng chỗ nhanh hơn, không thay cho việc đọc code.
