/**
 * Nhận diện DB trong Python ngoài SQL chuỗi và ORM đã có (Django, SQLAlchemy):
 *   PyMongo/Motor (`db.users.find()`, `db['users'].insert_one()`), Firestore (`db.collection('x')...get()`),
 *   boto3 DynamoDB (`table = dynamodb.Table('x')` rồi `table.put_item()`; client `put_item(TableName='x')`).
 * Peewee/Tortoise (`User.select()`, `User.filter()`) được xử lý như model: chỉ nối khi class là model đã biết.
 */
import { namedChildren, stringLiteralValue } from './adapter.js';
import type { DbTarget } from './facts.js';
import type { SyntaxNode } from './treeSitter.js';

export interface PyDbHit {
  access: 'reads' | 'writes';
  target: DbTarget;
}

const MONGO_READS = new Set(['find', 'find_one', 'aggregate', 'count_documents', 'estimated_document_count', 'distinct', 'watch', 'find_raw_batches']);
const MONGO_WRITES = new Set([
  'insert_one', 'insert_many', 'update_one', 'update_many', 'replace_one', 'delete_one', 'delete_many', 'bulk_write',
  'find_one_and_update', 'find_one_and_delete', 'find_one_and_replace', 'drop', 'create_index',
]);
const FIRESTORE_READS = new Set(['get', 'stream', 'list_documents', 'on_snapshot', 'count']);
const FIRESTORE_WRITES = new Set(['set', 'add', 'update', 'delete', 'create']);
const DYNAMO_READS = new Set(['get_item', 'query', 'scan', 'batch_get_item']);
const DYNAMO_WRITES = new Set(['put_item', 'update_item', 'delete_item', 'batch_write_item', 'batch_writer', 'transact_write_items']);
/** Peewee / Tortoise: method trên class model. */
export const MODEL_READS = new Set(['select', 'get', 'get_or_none', 'get_by_id', 'filter', 'all', 'exclude', 'first', 'exists', 'count', 'values', 'values_list']);
export const MODEL_WRITES = new Set(['create', 'insert', 'insert_many', 'bulk_create', 'update', 'delete', 'delete_by_id', 'replace', 'get_or_create', 'update_or_create']);

/** Gốc của chuỗi thuộc tính trông như kết nối Mongo: db, database, mongo, client, self.db... */
const MONGO_ROOT = /(^|_)(db|database|mongo|mongodb)$|^client$/i;

function args(call: SyntaxNode): SyntaxNode[] {
  const a = call.childForFieldName('arguments');
  return a ? namedChildren(a).filter((x) => x.type !== 'keyword_argument' && x.type !== 'comment') : [];
}

function keyword(call: SyntaxNode, key: string): SyntaxNode | undefined {
  const a = call.childForFieldName('arguments');
  for (const x of a ? namedChildren(a) : []) {
    if (x.type === 'keyword_argument' && x.childForFieldName('name')?.text === key) return x.childForFieldName('value') ?? undefined;
  }
  return undefined;
}

/** Tìm `.collection('x')` trong chuỗi gọi phía trước (Firestore). */
function firestoreCollection(node: SyntaxNode | null): string | undefined {
  let cur = node;
  while (cur) {
    if (cur.type === 'call') {
      const fn = cur.childForFieldName('function');
      if (fn?.type === 'attribute' && (fn.childForFieldName('attribute')?.text === 'collection' || fn.childForFieldName('attribute')?.text === 'collection_group')) {
        const name = stringLiteralValue(args(cur)[0]);
        if (name !== undefined) return name.split('/')[0];
      }
      cur = fn?.type === 'attribute' ? fn.childForFieldName('object') : null;
    } else if (cur.type === 'attribute') {
      cur = cur.childForFieldName('object');
    } else {
      return undefined;
    }
  }
  return undefined;
}

/** Biến giữ bảng DynamoDB: `orders = dynamodb.Table('orders')`, `self.table = boto3.resource(...).Table('x')`. */
export function collectDynamoTables(root: SyntaxNode): Map<string, string> {
  const out = new Map<string, string>();
  for (const asg of root.descendantsOfType('assignment')) {
    const right = asg?.childForFieldName('right');
    const left = asg?.childForFieldName('left')?.text;
    if (!right || !left || right.type !== 'call') continue;
    const fn = right.childForFieldName('function');
    if (fn?.type !== 'attribute' || fn.childForFieldName('attribute')?.text !== 'Table') continue;
    const name = stringLiteralValue(args(right)[0]);
    if (name !== undefined) out.set(left, name);
  }
  return out;
}

export function pyDbAccessOfCall(call: SyntaxNode, dynamoTables: ReadonlyMap<string, string>): PyDbHit[] {
  const fn = call.childForFieldName('function');
  if (fn?.type !== 'attribute') return [];
  const op = fn.childForFieldName('attribute')?.text ?? '';
  const receiver = fn.childForFieldName('object');
  if (!receiver) return [];

  // DynamoDB: biến bảng đã biết, chuỗi `.Table('x').op()`, hay client `op(TableName='x')`.
  if (DYNAMO_READS.has(op) || DYNAMO_WRITES.has(op)) {
    const access = DYNAMO_WRITES.has(op) ? 'writes' : 'reads';
    let name = dynamoTables.get(receiver.text);
    if (!name && receiver.type === 'call' && receiver.childForFieldName('function')?.text.endsWith('.Table')) name = stringLiteralValue(args(receiver)[0]);
    name ??= stringLiteralValue(keyword(call, 'TableName'));
    if (name) return [{ access, target: { type: 'collection', name, store: 'dynamodb' } }];
  }

  // Firestore: db.collection('x').document(id).get()
  if (FIRESTORE_READS.has(op) || FIRESTORE_WRITES.has(op)) {
    const name = firestoreCollection(receiver);
    if (name) return [{ access: FIRESTORE_WRITES.has(op) ? 'writes' : 'reads', target: { type: 'collection', name, store: 'firestore' } }];
  }

  // PyMongo / Motor: db.users.find(), db['users'].insert_one(), self.db.orders.find()
  if (MONGO_READS.has(op) || MONGO_WRITES.has(op)) {
    let name: string | undefined;
    let base: SyntaxNode | null = null;
    if (receiver.type === 'attribute') {
      name = receiver.childForFieldName('attribute')?.text;
      base = receiver.childForFieldName('object');
    } else if (receiver.type === 'subscript') {
      name = stringLiteralValue(receiver.childForFieldName('subscript'));
      base = receiver.childForFieldName('value');
    }
    const baseName = base?.type === 'attribute' ? base.childForFieldName('attribute')?.text : base?.text;
    if (name && baseName && MONGO_ROOT.test(baseName)) {
      return [{ access: MONGO_WRITES.has(op) ? 'writes' : 'reads', target: { type: 'collection', name, store: 'mongodb' } }];
    }
  }
  return [];
}
