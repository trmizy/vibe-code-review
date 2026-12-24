/**
 * Thông tin adapter thu được từ một file, dùng cho bước nối liên kết (resolve).
 * Adapter không tự nối giữa các file; nó chỉ mô tả "ở dòng này có lời gọi tới X".
 */

/** Gốc của một tham chiếu như `a.b.c()`. */
export type RefHead =
  /** Tên chưa biết là gì trong phạm vi cục bộ: có thể là symbol cùng file, import, hoặc global chưa khai báo. */
  | { type: 'name'; name: string }
  /** Biến cục bộ/tham số không rõ kiểu. */
  | { type: 'local'; name: string }
  /** Giá trị có kiểu đã biết (tên kiểu, tra trong phạm vi file). */
  | { type: 'typed'; typeName: string }
  | { type: 'this' }
  | { type: 'super' }
  /** Global của runtime: console, Math, print, len... */
  | { type: 'global'; name: string }
  /** Kết quả lời gọi, literal... */
  | { type: 'unknown' }
  /**
   * Export của một file chỉ biết qua đường dẫn (handler trong serverless.yml, template.yaml):
   * thử lần lượt các file ứng viên, file đầu tiên có trong repo được dùng. `path` là tên export.
   */
  | { type: 'file'; candidates: string[] };

export interface Ref {
  head: RefHead;
  /** Các thuộc tính sau gốc: `a.b.c` -> ['b', 'c']. */
  path: string[];
}

export type RefRole =
  | 'call'
  | 'new'
  | 'jsx'
  /** Hàm/class được truyền làm tham số (không gọi trực tiếp). */
  | 'callback'
  | 'decorator'
  /** Handler cuối của route. */
  | 'handler'
  /** Middleware của route. */
  | 'middleware'
  | 'extends';

export interface RefFact {
  /** Node chứa tham chiếu (hàm, method, route, class hoặc file). */
  from: string;
  ref: Ref;
  role: RefRole;
  line: number;
}

export interface ImportFact {
  /** Tên cục bộ; `*` cho `from x import *`; rỗng cho import chỉ để chạy side effect. */
  local: string;
  /** Module như viết trong code: `./a`, `services.x`, `..pkg`. */
  source: string;
  /** `default`, `*` (namespace) hoặc tên được import. */
  imported: string;
  line: number;
  /** Python `import a.b.c` (không alias): tên cục bộ `a` trỏ tới gói gốc. */
  dottedRoot?: boolean;
}

export interface ExportFact {
  exported: string;
  /** Tên cục bộ trong file (symbol hoặc tên import). */
  local: string;
}

export interface ReExportFact {
  source: string;
  /** `*` cho `export * from`. */
  imported: string;
  exported: string;
  line: number;
}

export interface TableDefFact {
  name: string;
  startLine: number;
  endLine: number;
  doc?: string;
  /** Class model ORM ánh xạ tới bảng. */
  classId?: string;
  /** Tên model Prisma (client dùng `prisma.<lowerCamel>`). */
  prismaModel?: string;
  /** Biến cấp file giữ model/bảng (Drizzle `pgTable`, Mongoose `model`, Sequelize `define`): nơi khác import biến này. */
  binding?: string;
  /** Loại kho: mongoose, typeorm, drizzle, firestore... (hiển thị trong mô tả). */
  store?: string;
  /** Nguồn định nghĩa, dùng để chọn khi trùng. */
  source: 'prisma' | 'orm' | 'sql';
}

export type DbTarget =
  | { type: 'table'; name: string }
  | { type: 'prisma'; accessor: string }
  /** `member`: thuộc tính của class đó trỏ tới model (EF Core `db.Orders` với `DbSet<Order> Orders`). */
  | { type: 'model'; ref: Ref; member?: string }
  /** Collection/bảng nhận theo nơi dùng (MongoDB, Firestore, DynamoDB, Knex, Supabase): tạo node nếu chưa có định nghĩa. */
  | { type: 'collection'; name: string; store: string };

/**
 * Class đứng thay cho một model: repository Spring Data (`interface OrderRepository extends JpaRepository<Order, Long>`),
 * hoặc thuộc tính `member` của DbContext EF Core (`DbSet<Order> Orders`). Truy cập qua nó được tính là truy cập bảng của model.
 */
export interface ModelAliasFact {
  /** Id node class/interface đứng thay. */
  owner: string;
  member?: string;
  /** Model thật (tra trong file khai báo alias). */
  entity: Ref;
  /** Tên bảng mặc định khi model không tự khai báo bảng (EF Core: tên thuộc tính DbSet). */
  table?: string;
  line?: number;
}

export interface DbAccessFact {
  from: string;
  line: number;
  access: 'reads' | 'writes';
  target: DbTarget;
}

/**
 * Gắn route của module khác dưới một tiền tố: Express `app.use('/api', router)`, Django `path('api/', include('x.urls'))`,
 * FastAPI `include_router(r, prefix=...)`, Flask `register_blueprint(bp, url_prefix=...)`.
 * Bước nối ghép tiền tố vào mọi route HTTP của module đích (kể cả nhiều tầng).
 */
export interface MountFact {
  prefix: string;
  /** Module như viết trong code (`./routes/orders`, `shop.api.urls`). */
  source?: string;
  /** Hoặc: tên cục bộ (import) trỏ tới router của module đích. */
  local?: string;
  /** Hoặc: hàm ở cùng package (Go `UsersRegister(v1.Group("/users"))` không có tên package). */
  samePackage?: boolean;
  /** Chỉ route đăng ký bên trong hàm này của module đích (tên đầy đủ), thay vì mọi route của module. */
  fn?: string;
  /** Hàm chứa lời gọi mount (tên đầy đủ): để ghép nhiều tầng khi chính hàm đó cũng được mount. */
  within?: string;
  line: number;
}

/**
 * Lời gọi ra ngoài tiến trình: HTTP tới một đường dẫn, hoặc gửi message lên một kênh (queue/topic/pattern).
 * Bước nối ghép với route/điểm vào khớp đường dẫn hoặc tên kênh; cạnh luôn là `inferred`.
 */
export interface OutboundFact {
  from: string;
  line: number;
  /** `prefixUnknown`: đường dẫn có phần đầu là biến (`${BASE_URL}/orders`): chỉ so phần đuôi. */
  http?: { method: string; path: string; prefixUnknown: boolean };
  /** `kinds`: loại điểm vào có thể nhận (MESSAGE, EVENT, QUEUE, KAFKA, SQS, SNS, PUBSUB). */
  message?: { channel: string; kinds: string[] };
}

export interface FileFacts {
  language: string;
  /**
   * Package/namespace của file với ngôn ngữ phân giải theo package (Go: thư mục, Java: `package`, C#/PHP: namespace,
   * Rust: đường dẫn module, Ruby/C++: chuỗi rỗng = phạm vi chung). Phân cách bằng dấu chấm, trừ Go (đường dẫn thư mục).
   */
  package?: string;
  imports: ImportFact[];
  exports: ExportFact[];
  reExports: ReExportFact[];
  refs: RefFact[];
  tables: TableDefFact[];
  db: DbAccessFact[];
  mounts: MountFact[];
  outbound: OutboundFact[];
  modelAliases?: ModelAliasFact[];
}

export function emptyFacts(language: string): FileFacts {
  return { language, imports: [], exports: [], reExports: [], refs: [], tables: [], db: [], mounts: [], outbound: [] };
}
