/**
 * Nhận diện DB trong TS/JS ngoài SQL chuỗi và Prisma:
 *   Định nghĩa: TypeORM/MikroORM `@Entity`, NestJS Mongoose `@Schema`, Sequelize (`Model.init`, `define`),
 *   Mongoose `model('User', schema)`, Drizzle `pgTable/mysqlTable/sqliteTable`, Objection `static tableName`.
 *   Truy cập: collection viết bằng chuỗi (MongoDB `collection('x')`, Knex `knex('x')`, Supabase `from('x')`,
 *   Firestore, DynamoDB `TableName`), và gọi qua model (`User.find()`, `getRepository(User)`, Drizzle `from(users)`).
 * Truy cập qua model chỉ thành cạnh khi bước nối tìm được định nghĩa model đó (không đoán theo tên).
 */
import { namedChildren, stringLiteralValue } from './adapter.js';
import type { DbTarget } from './facts.js';
import type { SyntaxNode } from './treeSitter.js';

export const DB_READS = new Set([
  'find', 'findOne', 'findById', 'findAll', 'findByPk', 'findAndCountAll', 'findAndCount', 'findOneBy', 'findBy', 'findOneOrFail',
  'aggregate', 'countDocuments', 'estimatedDocumentCount', 'count', 'distinct', 'exists', 'select', 'first', 'pluck', 'get',
  'getMany', 'getOne', 'getRawMany', 'getRawOne', 'scan', 'query', 'findMany', 'findFirst', 'lookup', 'onSnapshot', 'watch',
]);
export const DB_WRITES = new Set([
  'insert', 'insertOne', 'insertMany', 'create', 'bulkCreate', 'save', 'update', 'updateOne', 'updateMany', 'upsert',
  'delete', 'del', 'deleteOne', 'deleteMany', 'destroy', 'remove', 'replaceOne', 'findOneAndUpdate', 'findOneAndDelete',
  'findOneAndReplace', 'findByIdAndUpdate', 'findByIdAndDelete', 'findByIdAndRemove', 'bulkWrite', 'set', 'add', 'increment',
  'decrement', 'truncate', 'restore', 'softDelete', 'merge', 'put', 'transactWrite', 'batchWrite',
]);

/** Firestore modular: hàm nhận ref/query làm tham số đầu. */
const FIRESTORE_FNS: Record<string, 'reads' | 'writes'> = {
  getDoc: 'reads', getDocs: 'reads', getCountFromServer: 'reads', onSnapshot: 'reads', getDocFromCache: 'reads', getDocsFromServer: 'reads',
  setDoc: 'writes', addDoc: 'writes', updateDoc: 'writes', deleteDoc: 'writes',
};
/** DynamoDB: tên command/method -> đọc hay ghi. */
const DYNAMO_OPS: Record<string, 'reads' | 'writes'> = {
  GetCommand: 'reads', GetItemCommand: 'reads', QueryCommand: 'reads', ScanCommand: 'reads', BatchGetCommand: 'reads', BatchGetItemCommand: 'reads',
  PutCommand: 'writes', PutItemCommand: 'writes', UpdateCommand: 'writes', UpdateItemCommand: 'writes', DeleteCommand: 'writes',
  DeleteItemCommand: 'writes', BatchWriteCommand: 'writes', BatchWriteItemCommand: 'writes', TransactWriteCommand: 'writes',
  get: 'reads', getItem: 'reads', query: 'reads', scan: 'reads', batchGet: 'reads', put: 'writes', putItem: 'writes', update: 'writes',
  updateItem: 'writes', delete: 'writes', deleteItem: 'writes', batchWrite: 'writes', transactWrite: 'writes',
};
/** Tên hàm/biến trả về query builder Knex khi gọi với tên bảng: `knex('users')`, `db('users')`. */
const KNEX_CALLEE = /^(knex|db|trx|tx|database|qb|pg|mysql)$/i;
const TABLE_FACTORIES = /^(pgTable|mysqlTable|sqliteTable|singlestoreTable|pgView|mysqlView)$/;

export interface DbHit {
  access: 'reads' | 'writes';
  target: DbTarget;
}

function args(call: SyntaxNode): SyntaxNode[] {
  const a = call.childForFieldName('arguments');
  return a ? namedChildren(a).filter((x) => x.type !== 'comment') : [];
}

function strip(node: SyntaxNode | null | undefined): SyntaxNode | null {
  let cur = node ?? null;
  while (cur && ['parenthesized_expression', 'await_expression', 'as_expression', 'non_null_expression'].includes(cur.type)) cur = cur.namedChild(0);
  return cur;
}

/** `users` -> `users`; `User` -> `users`; `Category` -> `categories`. Quy ước số nhiều của Mongoose/Sequelize. */
export function pluralize(name: string): string {
  const lower = name.toLowerCase();
  if (/(s|x|z|ch|sh)$/.test(lower)) return `${lower}es`;
  if (/[^aeiou]y$/.test(lower)) return `${lower.slice(0, -1)}ies`;
  return `${lower}s`;
}

/** `OrderItem` -> `order_item` (quy ước mặc định của TypeORM). */
export function snakeCase(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1_$2')
    .toLowerCase();
}

/** Tên collection/bảng viết bằng chuỗi trong chuỗi gọi phía trước: `db.collection('users')`, `knex('users')`, `supabase.from('users')`. */
function literalCollection(node: SyntaxNode | null): { name: string; store: string } | undefined {
  let cur = strip(node);
  while (cur) {
    if (cur.type === 'call_expression') {
      const fn = cur.childForFieldName('function');
      const first = stringLiteralValue(args(cur)[0]);
      if (fn?.type === 'identifier' && first !== undefined && KNEX_CALLEE.test(fn.text)) return { name: first, store: 'knex' };
      if (fn?.type === 'member_expression') {
        const prop = fn.childForFieldName('property')?.text;
        const receiver = fn.childForFieldName('object');
        const root = receiver?.text.split(/[.(]/)[0] ?? '';
        if (first !== undefined) {
          if (prop === 'collection' || prop === 'collectionGroup') return { name: first.split('/')[0] ?? first, store: 'collection' };
          if ((prop === 'from' || prop === 'table' || prop === 'into') && !/^[A-Z]/.test(root)) return { name: first, store: prop === 'from' ? 'supabase/knex' : 'knex' };
        }
      }
      cur = fn?.type === 'member_expression' ? strip(fn.childForFieldName('object')) : null;
    } else if (cur.type === 'member_expression') {
      cur = strip(cur.childForFieldName('object'));
    } else {
      return undefined;
    }
  }
  return undefined;
}

/** Firestore modular: `collection(db, 'users')`, `doc(db, 'users', id)`, `query(collection(db, 'x'), ...)`. */
function firestoreRef(node: SyntaxNode | null | undefined): string | undefined {
  const n = strip(node);
  if (n?.type !== 'call_expression') return undefined;
  const fn = n.childForFieldName('function')?.text;
  const a = args(n);
  if (fn === 'collection' || fn === 'doc' || fn === 'collectionGroup') {
    const path = stringLiteralValue(a[1]) ?? stringLiteralValue(a[0]);
    return path?.split('/')[0];
  }
  if (fn === 'query') return firestoreRef(a[0]);
  return undefined;
}

/** `{ TableName: 'Orders', ... }` trong tham số đầu. */
function dynamoTable(node: SyntaxNode | null | undefined): string | undefined {
  const obj = strip(node);
  if (obj?.type !== 'object') return undefined;
  for (const pair of namedChildren(obj)) {
    if (pair.type !== 'pair') continue;
    const key = pair.childForFieldName('key')?.text.replace(/['"]/g, '');
    if (key === 'TableName') return stringLiteralValue(pair.childForFieldName('value'));
  }
  return undefined;
}

/** Đích là model/bảng khai báo bằng tên (class hoặc biến): bước nối tra định nghĩa. */
function modelTarget(name: string, path: string[] = []): DbTarget {
  return { type: 'model', ref: { head: { type: 'name', name }, path } };
}

/**
 * Truy cập DB của một lời gọi. `repoEntity`: field `this.x` có kiểu `Repository<User>` -> `User`.
 * Trả về mảng rỗng nếu không nhận ra.
 */
export function dbAccessOfCall(call: SyntaxNode, repoEntity: (field: string) => string | undefined): DbHit[] {
  const fn = call.childForFieldName('function');
  const a = args(call);
  if (!fn) return [];

  if (fn.type === 'identifier') {
    // Firestore modular
    const fs = FIRESTORE_FNS[fn.text];
    if (fs) {
      const name = firestoreRef(a[0]);
      return name ? [{ access: fs, target: { type: 'collection', name, store: 'firestore' } }] : [];
    }
    return [];
  }

  // new PutCommand({ TableName }) được xử lý ở dynamoOfNew.
  if (fn.type !== 'member_expression') return [];
  const op = fn.childForFieldName('property')?.text ?? '';
  const receiver = strip(fn.childForFieldName('object'));
  if (!receiver) return [];
  const access = DB_WRITES.has(op) ? 'writes' : DB_READS.has(op) ? 'reads' : undefined;

  // DynamoDB DocumentClient: client.put({ TableName: 'x' })
  const dynamoOp = DYNAMO_OPS[op];
  const dynamo = dynamoOp ? dynamoTable(a[0]) : undefined;
  if (dynamoOp && dynamo) return [{ access: dynamoOp, target: { type: 'collection', name: dynamo, store: 'dynamodb' } }];

  // Chuỗi có tên collection/bảng viết thẳng (xét trước, để `db.collection('x').update(filter)` không bị hiểu nhầm).
  const literal = literalCollection(receiver);
  if (literal && access) return [{ access, target: { type: 'collection', name: literal.name, store: literal.store } }];

  // Drizzle: db.select().from(users) | db.insert(users) | db.update(users) | db.delete(users).
  // Không áp dụng cho model viết hoa (`User.update(data)` là model tĩnh, xử lý ở dưới).
  const firstArg = strip(a[0]);
  const upperReceiver = receiver.type === 'identifier' && /^[A-Z]/.test(receiver.text);
  if (!literal && !upperReceiver && (op === 'from' || op === 'insert' || op === 'update' || op === 'delete') && firstArg?.type === 'identifier') {
    return [{ access: op === 'from' ? 'reads' : 'writes', target: modelTarget(firstArg.text) }];
  }

  if (!access) return [];

  // TypeORM: getRepository(User).find() / dataSource.getRepository(User).save() / manager.find(User, ...)
  const repoCall = receiver.type === 'call_expression' ? receiver : null;
  const repoFn = repoCall?.childForFieldName('function');
  const repoName = repoFn?.type === 'member_expression' ? repoFn.childForFieldName('property')?.text : repoFn?.text;
  if (repoCall && (repoName === 'getRepository' || repoName === 'getMongoRepository' || repoName === 'getCustomRepository')) {
    const entity = strip(args(repoCall)[0]);
    if (entity?.type === 'identifier') return [{ access, target: modelTarget(entity.text) }];
  }
  if (/(^|\.)(manager|entityManager|em)$/.test(receiver.text) && strip(a[0])?.type === 'identifier') {
    return [{ access, target: modelTarget(strip(a[0])?.text ?? '') }];
  }

  // this.userRepo.find() với field kiểu Repository<User> / Model<UserDocument>
  if (receiver.type === 'member_expression' && receiver.childForFieldName('object')?.type === 'this') {
    const field = receiver.childForFieldName('property')?.text;
    const entity = field ? repoEntity(field) : undefined;
    if (entity) return [{ access, target: modelTarget(entity) }];
  }

  // Drizzle relational: db.query.users.findMany()
  if (receiver.type === 'member_expression' && receiver.childForFieldName('object')?.text.endsWith('.query')) {
    const tableVar = receiver.childForFieldName('property')?.text;
    if (tableVar) return [{ access, target: modelTarget(tableVar) }];
  }

  // Model tĩnh: User.find(), Order.findAll(), Product.create()
  if (receiver.type === 'identifier' && /^[A-Z]/.test(receiver.text)) return [{ access, target: modelTarget(receiver.text) }];
  return [];
}

/** `new PutCommand({ TableName: 'Orders' })` (AWS SDK v3). */
export function dynamoOfNew(node: SyntaxNode): DbHit | undefined {
  const ctor = node.childForFieldName('constructor')?.text ?? '';
  const op = DYNAMO_OPS[ctor];
  if (!op || !ctor.endsWith('Command')) return undefined;
  const name = dynamoTable(args(node)[0]);
  return name ? { access: op, target: { type: 'collection', name, store: 'dynamodb' } } : undefined;
}

export interface TableDef {
  name: string;
  /** Biến cấp file giữ model/bảng (Drizzle, Mongoose model, Sequelize define). */
  binding?: string;
  store: string;
}

/** `export const users = pgTable('users', {...})`, `const User = mongoose.model('User', s)`, `sequelize.define('User', ...)`. */
export function tableOfDeclarator(name: string, value: SyntaxNode | null): TableDef | undefined {
  const v = strip(value);
  if (v?.type !== 'call_expression') return undefined;
  const fn = v.childForFieldName('function');
  const callee = fn?.type === 'member_expression' ? (fn.childForFieldName('property')?.text ?? '') : (fn?.text ?? '');
  const a = args(v);
  const first = stringLiteralValue(a[0]);
  if (TABLE_FACTORIES.test(callee) && first) return { name: first, binding: name, store: 'drizzle' };
  if (callee === 'model' && first && (fn?.type === 'identifier' || /mongoose|connection|conn|db/i.test(fn?.text ?? ''))) {
    return { name: stringLiteralValue(a[2]) ?? pluralize(first), binding: name, store: 'mongoose' };
  }
  if (callee === 'define' && first && /sequelize|db/i.test(fn?.text ?? '')) {
    return { name: optionString(a[2], 'tableName') ?? pluralize(first), binding: name, store: 'sequelize' };
  }
  return undefined;
}

/** Giá trị chuỗi của khoá trong object literal: `{ tableName: 'x' }`. */
export function optionString(node: SyntaxNode | null | undefined, key: string): string | undefined {
  const obj = strip(node);
  if (obj?.type !== 'object') return undefined;
  for (const pair of namedChildren(obj)) {
    if (pair.type === 'pair' && pair.childForFieldName('key')?.text.replace(/['"]/g, '') === key) return stringLiteralValue(pair.childForFieldName('value'));
  }
  return undefined;
}
