import {
  endLineOf,
  namedChildren,
  startLineOf,
  stringLiteralValue,
  type ExtractContext,
  type LanguageAdapter,
} from './adapter.js';
import type { Ref, RefHead, RefRole } from './facts.js';
import { sqlTablesInString } from './sql.js';
import { cleanJsComment } from './text.js';
import { prepareTypeScriptSource } from './tsWorkarounds.js';
import { fileRouteOf, HTTP_EXPORTS } from './fileRoutes.js';
import { joinRoutePath } from './routePath.js';
import { dbAccessOfCall, dynamoOfNew, optionString, pluralize, snakeCase, tableOfDeclarator } from './tsDb.js';
import type { SyntaxNode } from './treeSitter.js';
import { outboundOfCall, outboundOfNew, queueNameOfNew } from './tsOutbound.js';

/**
 * Adapter cho TS/TSX/JS/JSX.
 *
 * Node:
 * - Hàm lồng trong hàm khác không tạo node riêng (thuộc hàm cha).
 * - `const f = () => {}`, `const f = memo(() => {})`, `exports.f = ...`, `module.exports = {...}`.
 * - Method trong class và trong object literal cấp cao nhất.
 * - Route Express-style: `router.post('/x', ...handlers)` là MỘT node route, code handler inline thuộc route.
 *
 * Facts (cho bước nối): import/export, lời gọi kèm gốc (biến cục bộ, biến có kiểu, this, import...),
 * truy cập DB qua Prisma và câu SQL trong chuỗi.
 */

const FUNCTION_VALUE = new Set(['arrow_function', 'function_expression', 'function', 'generator_function']);
const FUNCTION_LIKE = new Set([...FUNCTION_VALUE, 'function_declaration', 'generator_function_declaration', 'method_definition']);
const WRAPPER_DENYLIST = new Set([
  'map', 'filter', 'reduce', 'reduceRight', 'forEach', 'find', 'findIndex', 'some', 'every',
  'flatMap', 'sort', 'then', 'catch', 'finally', 'setTimeout', 'setInterval', 'describe', 'it', 'test',
]);
const ROUTE_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'del', 'options', 'head', 'all']);
const ROUTER_FACTORY_CALL = /^(express|express\.Router|Router|fastify|Fastify|polka|createRouter)$/;
const ROUTER_FACTORY_NEW = /^(Router|KoaRouter|Hono|Elysia)$/;
const ROUTER_NAME = /^(app|router|routes)$|(Router|Routes|router)$/;
const MAX_OBJECT_DEPTH = 3;

const JS_GLOBALS = new Set([
  'console', 'Math', 'JSON', 'Object', 'Array', 'String', 'Number', 'Boolean', 'Symbol', 'BigInt', 'Date', 'RegExp',
  'Error', 'TypeError', 'RangeError', 'Promise', 'Map', 'Set', 'WeakMap', 'WeakSet', 'Reflect', 'Proxy', 'Intl',
  'window', 'document', 'globalThis', 'process', 'Buffer', 'require', 'module', 'exports', 'setTimeout', 'setInterval',
  'clearTimeout', 'clearInterval', 'queueMicrotask', 'structuredClone', 'fetch', 'URL', 'URLSearchParams', 'parseInt',
  'parseFloat', 'isNaN', 'isFinite', 'encodeURIComponent', 'decodeURIComponent', 'atob', 'btoa', 'localStorage',
  'sessionStorage', 'navigator', 'location', 'history', 'performance', 'crypto', 'TextEncoder', 'TextDecoder',
  'AbortController', 'FormData', 'Headers', 'Request', 'Response', 'Blob', 'File', 'Event', 'CustomEvent', 'alert',
  'Uint8Array', 'ArrayBuffer', 'DataView', 'Function', 'eval', 'undefined', 'NaN', 'Infinity',
]);

const PRISMA_READS = new Set(['findMany', 'findUnique', 'findUniqueOrThrow', 'findFirst', 'findFirstOrThrow', 'count', 'aggregate', 'groupBy']);
const PRISMA_WRITES = new Set(['create', 'createMany', 'createManyAndReturn', 'update', 'updateMany', 'upsert', 'delete', 'deleteMany']);

/** Bảng biến của một phạm vi: tên -> tên kiểu (undefined nếu không rõ). */
class Scope {
  readonly vars = new Map<string, string | undefined>();

  constructor(
    readonly parent: Scope | undefined,
    readonly isFile: boolean,
    /** Kiểu các field của class đang ở trong (cho `this.x`). */
    readonly classFields?: Map<string, string | undefined>,
  ) {}

  lookup(name: string): { scope: Scope; type: string | undefined } | undefined {
    if (this.vars.has(name)) return { scope: this, type: this.vars.get(name) };
    return this.parent?.lookup(name);
  }

  fields(): Map<string, string | undefined> | undefined {
    return this.classFields ?? this.parent?.fields();
  }
}

interface NodeScope {
  parentId: string;
  /** Tiền tố tên đầy đủ, ví dụ `OrderService`. */
  prefix: string;
}

interface FileFacts {
  routerVars: Set<string>;
  otherVars: Set<string>;
}

function unwrap(node: SyntaxNode | null): SyntaxNode | null {
  let cur = node;
  while (
    cur &&
    ['parenthesized_expression', 'as_expression', 'satisfies_expression', 'non_null_expression', 'type_assertion', 'await_expression'].includes(cur.type)
  ) {
    cur = cur.namedChild(cur.type === 'type_assertion' ? 1 : 0);
  }
  return cur;
}

function join(prefix: string, name: string): string {
  return prefix ? `${prefix}.${name}` : name;
}

/** Tên của key trong object/class: property_identifier, string, private `#x`. */
function memberName(node: SyntaxNode | null): string | undefined {
  if (!node) return undefined;
  if (node.type === 'property_identifier' || node.type === 'identifier' || node.type === 'private_property_identifier') {
    return node.text;
  }
  const str = stringLiteralValue(node);
  if (str !== undefined) return str;
  if (node.type === 'number') return node.text;
  return undefined; // computed key [x]: bỏ qua
}

/** Doc comment ngay trên node (không cách dòng trống), là `/** *\/` hoặc chuỗi `//`. */
function docFor(anchor: SyntaxNode): string | undefined {
  const comments: SyntaxNode[] = [];
  let expectedRow = anchor.startPosition.row;
  let cur = anchor.previousNamedSibling;
  while (cur && cur.type === 'comment') {
    if (cur.endPosition.row !== expectedRow - 1 && cur.endPosition.row !== expectedRow) break;
    // Comment nằm cuối dòng của câu lệnh trước không phải doc của node này.
    const before = cur.previousSibling;
    if (before && before.endPosition.row === cur.startPosition.row && before.type !== 'comment') break;
    const isBlock = cur.text.startsWith('/*');
    if (isBlock) {
      if (comments.length > 0) break; // block phải đứng sát node
      if (!cur.text.startsWith('/**')) break;
      comments.unshift(cur);
      break;
    }
    comments.unshift(cur);
    expectedRow = cur.startPosition.row;
    cur = cur.previousNamedSibling;
  }
  if (comments.length === 0) return undefined;
  return cleanJsComment(comments.map((c) => c.text).join('\n'));
}

/** Nếu value là hàm (hoặc hàm bọc trong memo/forwardRef/...), trả về node hàm bên trong. */
function functionValue(value: SyntaxNode | null, depth = 0): SyntaxNode | undefined {
  const v = unwrap(value);
  if (!v) return undefined;
  if (FUNCTION_VALUE.has(v.type)) return v;
  if (v.type === 'call_expression' && depth < 2) {
    const callee = v.childForFieldName('function');
    if (!callee) return undefined;
    const calleeName = callee.type === 'member_expression' ? callee.childForFieldName('property')?.text : callee.text;
    if (calleeName && WRAPPER_DENYLIST.has(calleeName)) return undefined;
    const args = v.childForFieldName('arguments');
    const first = args ? unwrap(args.namedChild(0)) : null;
    if (!first) return undefined;
    if (FUNCTION_VALUE.has(first.type)) return first;
    if (first.type === 'call_expression') return functionValue(first, depth + 1);
  }
  return undefined;
}

/** Lời gọi bọc hàm như memo(fn): trả về callee để ghi nhận tham chiếu (memo, asyncHandler...). */
function wrapperCalls(value: SyntaxNode | null): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  let v = unwrap(value);
  while (v && v.type === 'call_expression') {
    out.push(v);
    const args = v.childForFieldName('arguments');
    v = args ? unwrap(args.namedChild(0)) : null;
  }
  return out;
}

function collectFacts(root: SyntaxNode): FileFacts {
  const routerVars = new Set<string>();
  const otherVars = new Set<string>();
  for (const decl of root.descendantsOfType('variable_declarator')) {
    if (!decl) continue;
    const name = decl.childForFieldName('name');
    if (!name || name.type !== 'identifier') continue;
    const value = unwrap(decl.childForFieldName('value'));
    if (!value) continue;
    // require('express').Router() -> coi như express.Router()
    const factory = (value.childForFieldName('function')?.text ?? '').replace(/^require\(\s*['"]([\w@/-]+)['"]\s*\)/, '$1');
    if (value.type === 'call_expression' && ROUTER_FACTORY_CALL.test(factory)) {
      routerVars.add(name.text);
    } else if (value.type === 'new_expression' && ROUTER_FACTORY_NEW.test(value.childForFieldName('constructor')?.text ?? '')) {
      routerVars.add(name.text);
    } else {
      otherVars.add(name.text);
    }
  }
  return { routerVars, otherVars };
}

function isRouterReceiver(obj: SyntaxNode, facts: FileFacts): boolean {
  if (obj.type === 'identifier') {
    if (facts.routerVars.has(obj.text)) return true;
    if (facts.otherVars.has(obj.text)) return false;
    return ROUTER_NAME.test(obj.text);
  }
  // this.router.get(...) trong controller dạng class
  if (obj.type === 'member_expression') {
    const prop = obj.childForFieldName('property')?.text ?? '';
    return ROUTER_NAME.test(prop);
  }
  return false;
}

const HANDLER_ARG = new Set([
  'identifier', 'member_expression', 'call_expression', 'array', 'subscript_expression', ...FUNCTION_VALUE,
]);

/** Nhận diện `X.method('/path', ...handlers)`. Trả về [METHOD, path, các tham số handler] nếu là route. */
function routeOf(call: SyntaxNode, facts: FileFacts): [string, string, SyntaxNode[]] | undefined {
  const callee = call.childForFieldName('function');
  if (!callee || callee.type !== 'member_expression') return undefined;
  const method = callee.childForFieldName('property')?.text;
  const obj = callee.childForFieldName('object');
  if (!method || !ROUTE_METHODS.has(method) || !obj) return undefined;
  if (!isRouterReceiver(obj, facts)) return undefined;
  const args = call.childForFieldName('arguments');
  if (!args) return undefined;
  const list = namedChildren(args).filter((a) => a.type !== 'comment');
  if (list.length < 2) return undefined;
  const path = stringLiteralValue(list[0]);
  if (path === undefined || !(path.startsWith('/') || path === '*')) return undefined;
  const rest = list.slice(1).map((a) => unwrap(a) ?? a);
  const last = rest[rest.length - 1];
  if (!last || !HANDLER_ARG.has(last.type)) return undefined;
  // Ở giữa cho phép object (ví dụ options của Fastify), không cho phép literal khác.
  if (rest.slice(0, -1).some((a) => !HANDLER_ARG.has(a.type) && a.type !== 'object')) return undefined;
  const verb = method === 'del' ? 'DELETE' : method.toUpperCase();
  return [verb, path, rest];
}

// ---------- NestJS: điểm vào khai báo bằng decorator ----------

/** Decorator trên method của controller NestJS -> động từ HTTP. */
const NEST_HTTP: Record<string, string> = {
  Get: 'GET', Post: 'POST', Put: 'PUT', Patch: 'PATCH', Delete: 'DELETE', Options: 'OPTIONS', Head: 'HEAD', All: 'ALL',
};
/** Điểm vào không phải HTTP: microservice (message/event) và GraphQL. */
const NEST_OTHER: Record<string, string> = {
  MessagePattern: 'MESSAGE', EventPattern: 'EVENT', Query: 'QUERY', Mutation: 'MUTATION', Subscription: 'SUBSCRIPTION',
};

interface DecoratorCall {
  name: string;
  args: SyntaxNode[];
  node: SyntaxNode;
}

/** `@X(...)` hay `@X`: tên (bỏ namespace) và các tham số. */
function decoratorCall(d: SyntaxNode): DecoratorCall | undefined {
  const expr = d.namedChild(0);
  if (!expr) return undefined;
  const callee = expr.type === 'call_expression' ? expr.childForFieldName('function') : expr;
  const name = callee?.type === 'member_expression' ? callee.childForFieldName('property')?.text : callee?.text;
  if (!name) return undefined;
  const argsNode = expr.type === 'call_expression' ? expr.childForFieldName('arguments') : null;
  return { name, args: argsNode ? namedChildren(argsNode).filter((a) => a.type !== 'comment') : [], node: d };
}

/** Đường dẫn trong decorator: chuỗi, mảng chuỗi (lấy phần tử đầu) hoặc object `{ path: '...' }`. */
function decoratorPath(arg: SyntaxNode | undefined): string | undefined {
  const a = unwrap(arg ?? null);
  if (!a) return undefined;
  const s = stringLiteralValue(a);
  if (s !== undefined) return s;
  if (a.type === 'array') return decoratorPath(namedChildren(a)[0]);
  if (a.type === 'object') {
    for (const pair of namedChildren(a)) {
      if (pair.type === 'pair' && memberName(pair.childForFieldName('key')) === 'path') return decoratorPath(pair.childForFieldName('value') ?? undefined);
    }
  }
  return undefined;
}

// ---------- Firebase Functions ----------

const FIREBASE_V2: Record<string, string> = {
  onRequest: 'HTTPS', onCall: 'CALLABLE', onSchedule: 'SCHEDULE', onMessagePublished: 'PUBSUB', onTaskDispatched: 'TASK',
  onDocumentCreated: 'FIRESTORE', onDocumentUpdated: 'FIRESTORE', onDocumentDeleted: 'FIRESTORE', onDocumentWritten: 'FIRESTORE',
  onValueCreated: 'RTDB', onValueUpdated: 'RTDB', onValueDeleted: 'RTDB', onValueWritten: 'RTDB',
  onObjectFinalized: 'STORAGE', onObjectDeleted: 'STORAGE', onObjectArchived: 'STORAGE', onObjectMetadataUpdated: 'STORAGE',
};
const FIREBASE_V1_SERVICES: Record<string, string> = { https: 'HTTPS', firestore: 'FIRESTORE', pubsub: 'PUBSUB', storage: 'STORAGE', auth: 'AUTH', database: 'RTDB', tasks: 'TASK' };

/** Chuỗi gọi `functions.region('x').firestore.document('users/{id}').onCreate` -> các tên và chuỗi đi kèm. */
function callChain(call: SyntaxNode): { names: string[]; strings: string[] } {
  const names: string[] = [];
  const strings: string[] = [];
  let cur: SyntaxNode | null = call;
  while (cur) {
    if (cur.type === 'call_expression') {
      const first = namedChildren(cur.childForFieldName('arguments') ?? cur).find((a) => a.type !== 'comment');
      const s = stringLiteralValue(first);
      if (s !== undefined) strings.unshift(s);
      cur = cur.childForFieldName('function');
    } else if (cur.type === 'member_expression') {
      const prop = cur.childForFieldName('property')?.text;
      if (prop) names.unshift(prop);
      cur = cur.childForFieldName('object');
    } else {
      if (cur.type === 'identifier') names.unshift(cur.text);
      cur = null;
    }
  }
  return { names, strings };
}

/** Tên điểm vào Firebase Functions cho `export const <name> = <call>`; undefined nếu không phải trigger. */
function firebaseEntryName(call: SyntaxNode, exportName: string): string | undefined {
  const { names, strings } = callChain(call);
  const last = names[names.length - 1];
  if (!last) return undefined;
  let kind = FIREBASE_V2[last];
  if (!kind) {
    const service = names.find((n) => FIREBASE_V1_SERVICES[n]);
    if (!service || !/^on[A-Z]/.test(last)) return undefined;
    kind = FIREBASE_V1_SERVICES[service];
    if (service === 'pubsub' && last === 'onRun') kind = 'SCHEDULE';
  }
  if (kind === 'HTTPS') return `HTTPS /${exportName}`;
  if (kind === 'CALLABLE' || kind === 'TASK') return `${kind} ${exportName}`;
  const rawOp = last.replace(/^on(Document|Value|Object)?/, '').toLowerCase();
  // v2 dùng quá khứ (Created, Written), v1 dùng hiện tại (onCreate, onWrite): đưa về một dạng.
  const op = ({ created: 'create', updated: 'update', deleted: 'delete', written: 'write', finalized: 'finalize', archived: 'archive', metadataupdated: 'metadataupdate' } as Record<string, string>)[rawOp] ?? rawOp;
  const detail = strings[strings.length - 1];
  return [kind, detail, (kind === 'FIRESTORE' || kind === 'RTDB' || kind === 'STORAGE' || kind === 'AUTH') ? op : undefined].filter(Boolean).join(' ');
}

/** Kiểu repository/model của ORM: `Repository<User>`, `Model<UserDocument>` -> `User`. */
const REPO_TYPES = new Set(['Repository', 'MongoRepository', 'TreeRepository', 'EntityRepository', 'Model', 'ModelStatic', 'ModelCtor']);
function repoEntityFromAnnotation(annotation: SyntaxNode | null): string | undefined {
  if (!annotation) return undefined;
  const t = annotation.type === 'type_annotation' ? annotation.namedChild(0) : annotation;
  if (t?.type !== 'generic_type') return undefined;
  const name = (t.childForFieldName('name') ?? t.namedChild(0))?.text;
  if (!name || !REPO_TYPES.has(name)) return undefined;
  const typeArgs = namedChildren(t).find((c) => c.type === 'type_arguments');
  const first = typeArgs ? namedChildren(typeArgs)[0]?.text : undefined;
  // NestJS Mongoose: Model<UserDocument> với `type UserDocument = User & Document`.
  return first?.replace(/Document$/, '') || undefined;
}

/** Tên kiểu từ type_annotation: `: OrderService`, `: Repo<T>`, `: ns.Service`. Kiểu hợp/mảng: undefined. */
function typeFromAnnotation(annotation: SyntaxNode | null): string | undefined {
  if (!annotation) return undefined;
  const t = annotation.type === 'type_annotation' ? annotation.namedChild(0) : annotation;
  if (!t) return undefined;
  if (t.type === 'type_identifier' || t.type === 'nested_type_identifier') return t.text;
  if (t.type === 'generic_type') {
    const name = t.childForFieldName('name') ?? t.namedChild(0);
    return name ? typeFromAnnotation(name) : undefined;
  }
  return undefined;
}

/** Kiểu suy ra từ giá trị: `new X()` -> X. */
function typeFromValue(value: SyntaxNode | null): string | undefined {
  const v = unwrap(value);
  if (v?.type === 'new_expression') {
    const ctor = v.childForFieldName('constructor');
    if (ctor && (ctor.type === 'identifier' || ctor.type === 'member_expression')) return ctor.text.replace(/\s+/g, '');
  }
  return undefined;
}

/** Tên được khai báo bởi một pattern (identifier, destructuring). */
function patternNames(node: SyntaxNode | null, out: string[] = []): string[] {
  if (!node) return out;
  switch (node.type) {
    case 'identifier':
    case 'shorthand_property_identifier_pattern':
      out.push(node.text);
      return out;
    case 'pair_pattern':
      return patternNames(node.childForFieldName('value'), out);
    case 'assignment_pattern':
      return patternNames(node.childForFieldName('left'), out);
    case 'object_assignment_pattern':
      return patternNames(node.childForFieldName('left'), out);
    case 'rest_pattern':
      return patternNames(node.namedChild(0), out);
    case 'object_pattern':
    case 'array_pattern':
      for (const c of namedChildren(node)) patternNames(c, out);
      return out;
    default:
      return out;
  }
}

/** Tham số của hàm -> scope. */
function addParams(fn: SyntaxNode, scope: Scope): void {
  const single = fn.childForFieldName('parameter');
  if (single) patternNames(single).forEach((n) => scope.vars.set(n, undefined));
  const params = fn.childForFieldName('parameters');
  if (!params) return;
  for (const p of namedChildren(params)) {
    if (p.type === 'required_parameter' || p.type === 'optional_parameter') {
      const pattern = p.childForFieldName('pattern');
      const type = typeFromAnnotation(p.childForFieldName('type'));
      const names = patternNames(pattern);
      for (const n of names) scope.vars.set(n, pattern?.type === 'identifier' ? type : undefined);
    } else {
      patternNames(p).forEach((n) => scope.vars.set(n, undefined));
    }
  }
}

/**
 * `require('./m')`, `import('./m')` hay `await import('./m')` dùng làm giá trị khởi tạo: trả về call và module.
 * Tên gán từ đây là tên import (kể cả khi khai báo trong thân hàm, ví dụ test nạp module trong `it(...)`).
 */
function moduleCall(value: SyntaxNode | null): { call: SyntaxNode; source: string } | undefined {
  const v = unwrap(value);
  if (v?.type !== 'call_expression') return undefined;
  const callee = v.childForFieldName('function');
  if (!(callee?.type === 'import' || (callee?.type === 'identifier' && callee.text === 'require'))) return undefined;
  const source = stringLiteralValue(v.childForFieldName('arguments')?.namedChild(0));
  return source === undefined ? undefined : { call: v, source };
}

/** Biến cục bộ khai báo trong thân hàm (kể cả hàm lồng: gần đúng, đủ để không nối nhầm ra ngoài). */
function addLocals(body: SyntaxNode, scope: Scope): void {
  for (const d of body.descendantsOfType(['variable_declarator', 'function_declaration', 'class_declaration', 'catch_clause', 'for_in_statement'])) {
    if (!d) continue;
    if (d.type === 'variable_declarator') {
      if (moduleCall(d.childForFieldName('value'))) continue;
      const name = d.childForFieldName('name');
      if (name?.type === 'identifier') {
        scope.vars.set(name.text, typeFromAnnotation(d.childForFieldName('type')) ?? typeFromValue(d.childForFieldName('value')));
      } else {
        patternNames(name).forEach((n) => scope.vars.set(n, undefined));
      }
    } else if (d.type === 'catch_clause') {
      patternNames(d.childForFieldName('parameter')).forEach((n) => scope.vars.set(n, undefined));
    } else if (d.type === 'for_in_statement') {
      patternNames(d.childForFieldName('left')).forEach((n) => scope.vars.set(n, undefined));
    } else {
      const name = d.childForFieldName('name');
      if (name) scope.vars.set(name.text, undefined);
    }
  }
}

class TsWalker {
  private readonly facts: FileFacts;
  private readonly fileScope = new Scope(undefined, true);
  private readonly handledRequires = new Set<number>();
  /** Field có kiểu repository/model ORM: tên field -> entity (`userRepo` -> `User`). */
  private readonly repoFields = new Map<string, string>();
  /** Biến/field giữ queue BullMQ: `emailQueue` / `this.queue` -> tên queue. */
  private readonly queueVars = new Map<string, string>();

  constructor(
    private readonly ctx: ExtractContext,
    root: SyntaxNode,
  ) {
    this.facts = collectFacts(root);
    this.collectFileVars(root);
    this.collectModuleBindings(root);
    this.collectQueueVars(root);
  }

  /** `const q = new Queue('emails')`, `this.q = new Queue('emails')`, `@InjectQueue('emails') private q: Queue`. */
  private collectQueueVars(root: SyntaxNode): void {
    for (const d of root.descendantsOfType('variable_declarator')) {
      const name = d?.childForFieldName('name');
      const queue = queueNameOfNew(d?.childForFieldName('value'));
      if (name?.type === 'identifier' && queue) this.queueVars.set(name.text, queue);
    }
    for (const f of root.descendantsOfType(['public_field_definition', 'field_definition'])) {
      const name = memberName(f?.childForFieldName('name') ?? f?.childForFieldName('property') ?? null);
      const queue = queueNameOfNew(f?.childForFieldName('value'));
      if (name && queue) this.queueVars.set(`this.${name}`, queue);
    }
    for (const a of root.descendantsOfType('assignment_expression')) {
      const left = a?.childForFieldName('left');
      const queue = queueNameOfNew(a?.childForFieldName('right'));
      if (!queue || !left) continue;
      if (left.type === 'identifier') this.queueVars.set(left.text, queue);
      else if (left.type === 'member_expression' && left.childForFieldName('object')?.type === 'this') {
        this.queueVars.set(`this.${left.childForFieldName('property')?.text ?? ''}`, queue);
      }
    }
    for (const p of root.descendantsOfType(['required_parameter', 'optional_parameter'])) {
      const pattern = p?.childForFieldName('pattern');
      if (!p || pattern?.type !== 'identifier') continue;
      for (const d of namedChildren(p).filter((c) => c.type === 'decorator')) {
        const call = decoratorCall(d);
        const queue = call?.name === 'InjectQueue' ? stringLiteralValue(unwrap(call.args[0] ?? null)) : undefined;
        if (queue) this.queueVars.set(`this.${pattern.text}`, queue);
      }
    }
  }

  private importsFrom(test: (source: string) => boolean): boolean {
    return this.ctx.facts.imports.some((i) => test(i.source));
  }

  private outbound(fromId: string, at: SyntaxNode, out: ReturnType<typeof outboundOfNew>): void {
    if (out) this.ctx.facts.outbound.push({ from: fromId, line: startLineOf(at), ...out });
  }

  /** const x = require('./m') | const { a, b: c } = await import('./m'), ở bất kỳ đâu trong file. */
  private collectModuleBindings(root: SyntaxNode): void {
    for (const d of root.descendantsOfType('variable_declarator')) {
      const nameNode = d?.childForFieldName('name');
      const bound = moduleCall(d?.childForFieldName('value') ?? null);
      if (!nameNode || !bound) continue;
      const { call, source } = bound;
      this.handledRequires.add(call.id);
      const line = startLineOf(call);
      if (nameNode.type === 'identifier') {
        this.ctx.facts.imports.push({ local: nameNode.text, source, imported: '*', line });
      } else if (nameNode.type === 'object_pattern') {
        for (const p of namedChildren(nameNode)) {
          if (p.type === 'shorthand_property_identifier_pattern') {
            this.ctx.facts.imports.push({ local: p.text, source, imported: p.text, line });
          } else if (p.type === 'pair_pattern') {
            const key = memberName(p.childForFieldName('key'));
            const local = patternNames(p.childForFieldName('value'))[0];
            if (key && local) this.ctx.facts.imports.push({ local, source, imported: key, line });
          }
        }
      } else {
        this.ctx.facts.imports.push({ local: '', source, imported: '*', line });
      }
    }
  }

  // ---------- phạm vi file ----------

  /** Biến cấp file có kiểu biết trước: `const service = new OrderService()`. */
  private collectFileVars(root: SyntaxNode): void {
    for (const stmt of namedChildren(root)) {
      const decl = stmt.type === 'export_statement' ? stmt.childForFieldName('declaration') : stmt;
      if (!decl || (decl.type !== 'lexical_declaration' && decl.type !== 'variable_declaration')) continue;
      for (const d of namedChildren(decl)) {
        if (d.type !== 'variable_declarator') continue;
        const name = d.childForFieldName('name');
        if (name?.type !== 'identifier') continue;
        const type = typeFromAnnotation(d.childForFieldName('type')) ?? typeFromValue(d.childForFieldName('value'));
        if (type) this.fileScope.vars.set(name.text, type);
      }
    }
  }

  // ---------- tham chiếu ----------

  private makeRef(expr: SyntaxNode | null, scope: Scope): { ref: Ref; at: SyntaxNode } | undefined {
    let cur = unwrap(expr);
    if (!cur) return undefined;
    const path: string[] = [];
    let at: SyntaxNode = cur;
    let first = true;
    while (cur && cur.type === 'member_expression') {
      const prop = cur.childForFieldName('property');
      if (!prop || (prop.type !== 'property_identifier' && prop.type !== 'private_property_identifier')) return undefined;
      path.unshift(prop.text);
      if (first) {
        at = prop;
        first = false;
      }
      cur = unwrap(cur.childForFieldName('object'));
    }
    if (!cur) return undefined;
    let head: RefHead;
    if (cur.type === 'identifier') {
      const name = cur.text;
      const found = scope.lookup(name);
      if (found && !found.scope.isFile) {
        head = found.type ? { type: 'typed', typeName: found.type } : { type: 'local', name };
      } else if (found?.type) {
        head = { type: 'typed', typeName: found.type };
      } else if (JS_GLOBALS.has(name)) {
        head = { type: 'global', name };
      } else {
        head = { type: 'name', name };
      }
    } else if (cur.type === 'this') {
      head = { type: 'this' };
      const fieldType = path.length >= 2 && path[0] !== undefined ? scope.fields()?.get(path[0]) : undefined;
      if (fieldType) {
        head = { type: 'typed', typeName: fieldType };
        path.shift();
      }
    } else if (cur.type === 'super') {
      head = { type: 'super' };
    } else {
      head = { type: 'unknown' };
    }
    if (first) at = cur;
    return { ref: { head, path }, at };
  }

  private ref(from: string, expr: SyntaxNode | null, role: RefRole, scope: Scope): void {
    const r = this.makeRef(expr, scope);
    if (r) this.ctx.addRef(from, r.ref, role, r.at);
  }

  // ---------- duyệt biểu thức ----------

  /** Duyệt cây con: ghi lời gọi, route, SQL. Không tạo node cho hàm lồng. */
  private visit(node: SyntaxNode | null, fromId: string, scope: Scope): void {
    if (!node) return;
    switch (node.type) {
      case 'call_expression':
        this.visitCall(node, fromId, scope, undefined);
        return;
      case 'new_expression': {
        this.ref(fromId, node.childForFieldName('constructor'), 'new', scope);
        const dynamo = dynamoOfNew(node);
        if (dynamo) this.ctx.addDb(fromId, dynamo.access, dynamo.target, node);
        this.outbound(fromId, node, outboundOfNew(node));
        // BullMQ consumer: new Worker('emails', processor)
        const ctorName = node.childForFieldName('constructor')?.text;
        const argList = node.childForFieldName('arguments');
        const ctorArgs = (argList ? namedChildren(argList) : []).filter((c) => c.type !== 'comment');
        const queue = stringLiteralValue(unwrap(ctorArgs[0] ?? null));
        if (!this.ctx.isTest && ctorName === 'Worker' && queue && ctorArgs[1] && this.importsFrom((s) => s === 'bullmq' || s === 'bull')) {
          this.addRoute(node, ['QUEUE', queue, [ctorArgs[1]]], fromId, scope, undefined);
          for (const extra of ctorArgs.slice(2)) this.visit(extra, fromId, scope);
          return;
        }
        this.visit(node.childForFieldName('arguments'), fromId, scope);
        return;
      }
      case 'jsx_self_closing_element':
      case 'jsx_opening_element': {
        const name = node.childForFieldName('name');
        const last = name?.text.split('.').pop() ?? '';
        if (name && /^[A-Z]/.test(last)) this.ref(fromId, name, 'jsx', scope);
        for (const c of namedChildren(node)) if (c.id !== name?.id) this.visit(c, fromId, scope);
        return;
      }
      case 'string':
        this.sql(stringLiteralValue(node) ?? '', fromId, node);
        return;
      case 'template_string': {
        const text = namedChildren(node).reduce(
          (acc, c) => (c.type === 'template_substitution' ? acc.replace(c.text, () => ' $1 ') : acc),
          node.text.slice(1, -1),
        );
        this.sql(text, fromId, node);
        for (const c of namedChildren(node)) if (c.type === 'template_substitution') this.visit(c, fromId, scope);
        return;
      }
      case 'import_statement':
        return;
      default:
        if (FUNCTION_LIKE.has(node.type)) {
          const inner = new Scope(scope, false);
          addParams(node, inner);
          const body = node.childForFieldName('body');
          if (body) addLocals(body, inner);
          this.visit(body, fromId, inner);
          return;
        }
        for (const c of namedChildren(node)) this.visit(c, fromId, scope);
    }
  }

  private sql(text: string, fromId: string, at: SyntaxNode): void {
    const tables = sqlTablesInString(text);
    if (!tables) return;
    for (const name of tables.reads) this.ctx.addDb(fromId, 'reads', { type: 'table', name }, at);
    for (const name of tables.writes) this.ctx.addDb(fromId, 'writes', { type: 'table', name }, at);
  }

  private visitCall(call: SyntaxNode, fromId: string, scope: Scope, statement: SyntaxNode | undefined): void {
    const route = this.ctx.isTest ? undefined : routeOf(call, this.facts);
    if (route) {
      this.addRoute(call, route, fromId, scope, statement);
      return;
    }
    const callee = call.childForFieldName('function');
    const args = call.childForFieldName('arguments');

    // amqplib consumer: channel.consume('orders', handler)
    if (!this.ctx.isTest && callee?.type === 'member_expression' && callee.childForFieldName('property')?.text === 'consume' && args) {
      const list = namedChildren(args).filter((a) => a.type !== 'comment');
      const queue = stringLiteralValue(unwrap(list[0] ?? null));
      if (queue && list[1] && this.importsFrom((s) => s === 'amqplib' || s.startsWith('amqplib/') || s === 'amqp-connection-manager')) {
        this.addRoute(call, ['QUEUE', queue, [list[1]]], fromId, scope, statement);
        return;
      }
    }

    // Express/Koa/Hono: router.use('/api/orders', ordersRouter | require('./orders')) -> gắn route của module đó dưới tiền tố.
    if (callee?.type === 'member_expression' && callee.childForFieldName('property')?.text === 'use' && args) {
      const obj = callee.childForFieldName('object');
      const list = namedChildren(args).filter((a) => a.type !== 'comment');
      const prefix = stringLiteralValue(list[0]);
      if (obj && prefix?.startsWith('/') && isRouterReceiver(obj, this.facts)) {
        const line = startLineOf(call);
        for (const a of list.slice(1)) {
          const v = unwrap(a);
          if (v?.type === 'identifier') this.ctx.facts.mounts.push({ prefix, local: v.text, line });
          else if (v?.type === 'member_expression') {
            // routes.orders hay ordersModule.router: gốc là tên import
            const head = v.text.split('.')[0];
            if (head) this.ctx.facts.mounts.push({ prefix, local: head, line });
          } else if (v?.type === 'call_expression' && v.childForFieldName('function')?.text === 'require') {
            const source = stringLiteralValue(v.childForFieldName('arguments')?.namedChild(0));
            if (source !== undefined) this.ctx.facts.mounts.push({ prefix, source, line });
          }
        }
      }
    }
    // require('./x') và import('./x') không gắn tên: chỉ là phụ thuộc file.
    if (callee?.type === 'identifier' && callee.text === 'require' && !this.handledRequires.has(call.id)) {
      const src = stringLiteralValue(args?.namedChild(0));
      if (src !== undefined) this.ctx.facts.imports.push({ local: '', source: src, imported: '*', line: startLineOf(call) });
    }
    if (callee?.type === 'import' && !this.handledRequires.has(call.id)) {
      const src = stringLiteralValue(args?.namedChild(0));
      if (src !== undefined) this.ctx.facts.imports.push({ local: '', source: src, imported: '*', line: startLineOf(call) });
    }

    const r = this.makeRef(callee, scope);
    if (r) {
      this.ctx.addRef(fromId, r.ref, 'call', r.at);
      const { path } = r.ref;
      const op = path[path.length - 1];
      const accessor = path[path.length - 2];
      if (path.length >= 2 && op && accessor && r.ref.head.type !== 'global') {
        if (PRISMA_READS.has(op)) this.ctx.addDb(fromId, 'reads', { type: 'prisma', accessor }, r.at);
        else if (PRISMA_WRITES.has(op)) this.ctx.addDb(fromId, 'writes', { type: 'prisma', accessor }, r.at);
      }
    }
    for (const hit of dbAccessOfCall(call, (field) => this.repoFields.get(field))) this.ctx.addDb(fromId, hit.access, hit.target, call);
    this.outbound(fromId, call, outboundOfCall(call, (q) => this.queueVars.get(q)));
    this.sequelizeInit(call);
    // Phần bên trong callee (ví dụ a().b(): lời gọi a()).
    if (callee && callee.type === 'member_expression') this.visitMemberObject(callee, fromId, scope);
    else if (callee && callee.type !== 'identifier') this.visit(callee, fromId, scope);

    if (!args) return;
    if (args.type === 'template_string') {
      this.visit(args, fromId, scope);
      return;
    }
    for (const arg of namedChildren(args)) {
      const a = unwrap(arg);
      if (a && (a.type === 'identifier' || a.type === 'member_expression')) {
        this.ref(fromId, a, 'callback', scope);
        if (a.type === 'member_expression') this.visitMemberObject(a, fromId, scope);
      } else {
        this.visit(arg, fromId, scope);
      }
    }
  }

  private visitMemberObject(member: SyntaxNode, fromId: string, scope: Scope): void {
    let obj = member.childForFieldName('object');
    while (obj && obj.type === 'member_expression') obj = obj.childForFieldName('object');
    if (obj && obj.type !== 'identifier' && obj.type !== 'this' && obj.type !== 'super') this.visit(obj, fromId, scope);
  }

  private addRoute(
    call: SyntaxNode,
    [verb, path, handlers]: [string, string, SyntaxNode[]],
    parentId: string,
    scope: Scope,
    statement: SyntaxNode | undefined,
  ): void {
    const qualifiedName = `${verb} ${path}`;
    // Câu lệnh chỉ gồm lời gọi route: vùng và doc theo câu lệnh.
    const whole = statement ?? call;
    const routeId = this.ctx.addSymbol({
      kind: 'route',
      name: qualifiedName,
      qualifiedName,
      from: whole,
      parentId,
      doc: statement ? docFor(statement) : undefined,
    });
    handlers.forEach((h, i) => {
      const isLast = i === handlers.length - 1;
      const elements = h.type === 'array' ? namedChildren(h) : [h];
      for (const el of elements) {
        const e = unwrap(el) ?? el;
        if (e.type === 'identifier' || e.type === 'member_expression') {
          this.ref(routeId, e, isLast && h.type !== 'array' ? 'handler' : 'middleware', scope);
        } else {
          this.visit(e, routeId, scope);
        }
      }
    });
  }

  // ---------- câu lệnh và khai báo ----------

  statements(parent: SyntaxNode, scope: NodeScope): void {
    for (const stmt of namedChildren(parent)) this.statement(stmt, scope, stmt);
  }

  /** anchor: node để lấy doc và dòng bắt đầu (ví dụ export_statement bao ngoài). */
  private statement(stmt: SyntaxNode, scope: NodeScope, anchor: SyntaxNode): void {
    switch (stmt.type) {
      case 'export_statement':
        this.exportStatement(stmt, scope);
        return;
      case 'import_statement':
        this.importStatement(stmt);
        return;
      case 'function_declaration':
      case 'generator_function_declaration': {
        const name = stmt.childForFieldName('name')?.text ?? 'default';
        this.addFunction('function', name, scope, anchor, stmt, stmt);
        return;
      }
      case 'class_declaration':
      case 'abstract_class_declaration':
      case 'class': {
        const name = stmt.childForFieldName('name')?.text ?? 'default';
        this.addClass(name, scope, anchor, stmt);
        return;
      }
      case 'lexical_declaration':
      case 'variable_declaration': {
        const declarators = namedChildren(stmt).filter((c) => c.type === 'variable_declarator');
        for (const d of declarators) {
          // Một declarator: vùng là cả câu lệnh (kể cả `export`); nhiều declarator: vùng là từng cái.
          const span = declarators.length === 1 ? anchor : d;
          this.declarator(d, scope, span);
        }
        return;
      }
      case 'expression_statement': {
        const expr = unwrap(stmt.namedChild(0));
        if (expr?.type === 'assignment_expression') {
          this.assignment(expr, scope, anchor);
          return;
        }
        if (expr?.type === 'call_expression') {
          this.visitCall(expr, scope.parentId, this.fileScope, stmt);
          return;
        }
        this.visit(stmt, scope.parentId, this.fileScope);
        return;
      }
      case 'comment':
      case 'interface_declaration':
      case 'type_alias_declaration':
      case 'enum_declaration':
      case 'function_signature':
      case 'ambient_declaration':
        return;
      default:
        // if/try/block cấp cao nhất: tìm lời gọi và route, không tạo hàm.
        this.visit(stmt, scope.parentId, this.fileScope);
    }
  }

  private importStatement(stmt: SyntaxNode): void {
    const source = stringLiteralValue(stmt.childForFieldName('source'));
    if (source === undefined) return;
    const line = startLineOf(stmt);
    const clause = namedChildren(stmt).find((c) => c.type === 'import_clause');
    if (!clause) {
      this.ctx.facts.imports.push({ local: '', source, imported: '*', line });
      return;
    }
    for (const c of namedChildren(clause)) {
      if (c.type === 'identifier') {
        this.ctx.facts.imports.push({ local: c.text, source, imported: 'default', line });
      } else if (c.type === 'namespace_import') {
        const id = namedChildren(c).find((x) => x.type === 'identifier');
        if (id) this.ctx.facts.imports.push({ local: id.text, source, imported: '*', line });
      } else if (c.type === 'named_imports') {
        for (const spec of namedChildren(c)) {
          if (spec.type !== 'import_specifier') continue;
          const name = spec.childForFieldName('name');
          const alias = spec.childForFieldName('alias');
          const imported = name ? (stringLiteralValue(name) ?? name.text) : undefined;
          if (imported) this.ctx.facts.imports.push({ local: alias?.text ?? imported, source, imported, line });
        }
      }
    }
  }

  private exportStatement(stmt: SyntaxNode, scope: NodeScope): void {
    const source = stringLiteralValue(stmt.childForFieldName('source'));
    const line = startLineOf(stmt);
    const decl = stmt.childForFieldName('declaration');
    if (decl) {
      // `export default function X` cũng nằm ở trường declaration: export tên `default`.
      const isDefault = stmt.children.some((c) => c?.type === 'default');
      for (const name of this.declaredNames(decl)) {
        this.ctx.facts.exports.push({ exported: isDefault ? 'default' : name, local: name });
      }
      this.statement(decl, scope, stmt);
      return;
    }
    const value = stmt.childForFieldName('value');
    if (value) {
      const v = unwrap(value);
      if (v?.type === 'identifier') {
        this.ctx.facts.exports.push({ exported: 'default', local: v.text });
      } else {
        const named = v?.childForFieldName('name')?.text;
        this.ctx.facts.exports.push({ exported: 'default', local: named ?? 'default' });
        this.defaultExport(value, scope, stmt);
      }
      return;
    }
    const clause = namedChildren(stmt).find((c) => c.type === 'export_clause');
    const nsExport = namedChildren(stmt).find((c) => c.type === 'namespace_export');
    if (source !== undefined) {
      this.ctx.facts.imports.push({ local: '', source, imported: '*', line });
      if (clause) {
        for (const spec of namedChildren(clause)) {
          if (spec.type !== 'export_specifier') continue;
          const name = spec.childForFieldName('name')?.text;
          const alias = spec.childForFieldName('alias')?.text;
          if (name) this.ctx.facts.reExports.push({ source, imported: name, exported: alias ?? name, line });
        }
      } else if (nsExport) {
        const id = namedChildren(nsExport).find((x) => x.type === 'identifier');
        if (id) this.ctx.facts.reExports.push({ source, imported: '*', exported: id.text, line });
      } else {
        this.ctx.facts.reExports.push({ source, imported: '*', exported: '*', line });
      }
      return;
    }
    if (clause) {
      for (const spec of namedChildren(clause)) {
        if (spec.type !== 'export_specifier') continue;
        const name = spec.childForFieldName('name')?.text;
        const alias = spec.childForFieldName('alias')?.text;
        if (name) this.ctx.facts.exports.push({ exported: alias ?? name, local: name });
      }
    }
  }

  private declaredNames(decl: SyntaxNode): string[] {
    if (decl.type === 'lexical_declaration' || decl.type === 'variable_declaration') {
      return namedChildren(decl)
        .filter((d) => d.type === 'variable_declarator')
        .flatMap((d) => patternNames(d.childForFieldName('name')));
    }
    const name = decl.childForFieldName('name')?.text;
    return name ? [name] : [];
  }

  private defaultExport(value: SyntaxNode, scope: NodeScope, anchor: SyntaxNode): void {
    const v = unwrap(value);
    if (!v) return;
    if (v.type === 'class') {
      this.addClass(v.childForFieldName('name')?.text ?? 'default', scope, anchor, v);
      return;
    }
    if (v.type === 'object') {
      this.objectMembers(v, scope, 'default', 'method', 0);
      return;
    }
    const fn = functionValue(v);
    if (fn) {
      const name = fn.childForFieldName('name')?.text ?? 'default';
      const id = this.addFunction('function', name, scope, anchor, anchor, fn);
      for (const w of wrapperCalls(v)) this.ref(id, w.childForFieldName('function'), 'call', this.fileScope);
      return;
    }
    this.visit(v, scope.parentId, this.fileScope);
  }

  private declarator(d: SyntaxNode, scope: NodeScope, span: SyntaxNode): void {
    const nameNode = d.childForFieldName('name');
    const value = unwrap(d.childForFieldName('value'));
    if (!nameNode || !value) return;

    // const x = require('./m') | const { a } = await import('./m'): đã ghi thành import ở collectModuleBindings.
    if (moduleCall(value)) return;

    if (nameNode.type !== 'identifier') {
      this.visit(value, scope.parentId, this.fileScope);
      return;
    }
    const name = nameNode.text;
    const tableDef = scope.parentId === this.ctx.fileNodeId ? tableOfDeclarator(name, value) : undefined;
    if (tableDef) {
      this.ctx.facts.tables.push({ name: tableDef.name, startLine: startLineOf(span), endLine: endLineOf(span), source: 'orm', binding: name, store: tableDef.store });
    }
    if (value.type === 'call_expression' && this.firebaseEntry(name, value, span, scope)) return;
    if (value.type === 'class') {
      this.addClass(name, scope, span, value);
      return;
    }
    if (value.type === 'object') {
      this.objectMembers(value, scope, name, 'method', 0);
      return;
    }
    const fn = functionValue(value);
    if (fn) {
      const id = this.addFunction('function', name, scope, span, span, fn);
      for (const w of wrapperCalls(value)) this.ref(id, w.childForFieldName('function'), 'call', this.fileScope);
      return;
    }
    this.visit(value, scope.parentId, this.fileScope);
  }

  private assignment(expr: SyntaxNode, scope: NodeScope, anchor: SyntaxNode): void {
    const left = expr.childForFieldName('left');
    const right = unwrap(expr.childForFieldName('right'));
    if (!left || !right) return;
    const target = left.text.replace(/\s+/g, '');

    // module.exports = { a() {}, b: () => {}, c } | module.exports = function name() {} | module.exports = X
    if (target === 'module.exports' || target === 'exports') {
      if (right.type === 'identifier') {
        this.ctx.facts.exports.push({ exported: 'default', local: right.text });
        return;
      }
      if (right.type === 'object') {
        for (const member of namedChildren(right)) {
          if (member.type === 'shorthand_property_identifier') {
            this.ctx.facts.exports.push({ exported: member.text, local: member.text });
          } else if (member.type === 'pair') {
            const key = memberName(member.childForFieldName('key'));
            const value = unwrap(member.childForFieldName('value'));
            if (key && value?.type === 'identifier') this.ctx.facts.exports.push({ exported: key, local: value.text });
          }
        }
        this.objectMembers(right, scope, '', 'function', 0);
        return;
      }
      const fn = functionValue(right);
      if (fn) {
        const name = fn.childForFieldName('name')?.text ?? 'default';
        this.ctx.facts.exports.push({ exported: 'default', local: name });
        this.addFunction('function', name, scope, anchor, anchor, fn);
        return;
      }
      this.visit(right, scope.parentId, this.fileScope);
      return;
    }

    if (left.type === 'member_expression') {
      const obj = left.childForFieldName('object')?.text.replace(/\s+/g, '') ?? '';
      const prop = memberName(left.childForFieldName('property'));
      const isExports = obj === 'exports' || obj === 'module.exports';
      if (prop && isExports && right.type === 'call_expression' && this.firebaseEntry(prop, right, anchor, scope)) return;
      if (prop && isExports && right.type === 'identifier') {
        this.ctx.facts.exports.push({ exported: prop, local: right.text });
        return;
      }
      const fn = functionValue(right);
      if (prop && fn) {
        // exports.f = ... | module.exports.f = ...
        if (isExports) {
          this.ctx.facts.exports.push({ exported: prop, local: prop });
          this.addFunction('function', prop, scope, anchor, anchor, fn);
          return;
        }
        // Foo.prototype.bar = function () {}
        const proto = /^([A-Za-z_$][\w$]*)\.prototype$/.exec(obj);
        if (proto?.[1]) {
          this.addFunction('method', prop, { ...scope, prefix: join(scope.prefix, proto[1]) }, anchor, anchor, fn);
          return;
        }
      }
    }
    this.visit(expr, scope.parentId, this.fileScope);
  }

  private objectMembers(obj: SyntaxNode, scope: NodeScope, prefix: string, kind: 'method' | 'function', depth: number): void {
    const fullPrefix = prefix ? join(scope.prefix, prefix) : scope.prefix;
    for (const member of namedChildren(obj)) {
      if (member.type === 'method_definition') {
        const name = memberName(member.childForFieldName('name'));
        if (name) this.addFunction(kind, name, { ...scope, prefix: fullPrefix }, member, member, member);
      } else if (member.type === 'pair') {
        const name = memberName(member.childForFieldName('key'));
        const value = unwrap(member.childForFieldName('value'));
        if (!name || !value) continue;
        const fn = functionValue(value);
        if (fn) {
          this.addFunction(kind, name, { ...scope, prefix: fullPrefix }, member, member, fn);
        } else if (value.type === 'object' && depth + 1 < MAX_OBJECT_DEPTH) {
          this.objectMembers(value, { ...scope, prefix: fullPrefix }, name, kind, depth + 1);
        } else {
          this.visit(value, scope.parentId, this.fileScope);
        }
      }
    }
  }

  private addClass(name: string, scope: NodeScope, anchor: SyntaxNode, cls: SyntaxNode): void {
    const qualifiedName = join(scope.prefix, name);
    const id = this.ctx.addSymbol({
      kind: 'class',
      name,
      qualifiedName,
      from: anchor,
      parentId: scope.parentId,
      doc: docFor(anchor),
    });
    // extends
    for (const heritage of namedChildren(cls).filter((c) => c.type === 'class_heritage')) {
      const ext = namedChildren(heritage).find((c) => c.type === 'extends_clause');
      const value = ext ? (ext.childForFieldName('value') ?? ext.namedChild(0)) : heritage.namedChild(0);
      if (value) this.ref(id, value, 'extends', this.fileScope);
    }
    // `@X() export class` hay `export @X() class`: decorator có thể nằm ở export_statement bao ngoài.
    const decoratorsBefore = [...(anchor !== cls ? namedChildren(anchor) : []), ...namedChildren(cls)].filter((c) => c.type === 'decorator');
    for (const d of decoratorsBefore) this.decorator(d, id, this.fileScope);
    const classDecorators = decoratorsBefore.map(decoratorCall).filter((c): c is DecoratorCall => c !== undefined);
    const controller = classDecorators.find((c) => c.name === 'Controller');
    const isResolver = classDecorators.some((c) => c.name === 'Resolver');
    const controllerPrefix = controller ? (decoratorPath(controller.args[0]) ?? '') : undefined;
    // NestJS Bull/BullMQ: @Processor('emails') + @Process() hoặc WorkerHost.process()
    const processor = classDecorators.find((c) => c.name === 'Processor');
    const processorQueue =
      processor && !this.ctx.isTest && this.importsFrom((s) => s === '@nestjs/bull' || s === '@nestjs/bullmq')
        ? (stringLiteralValue(unwrap(processor.args[0] ?? null)) ?? optionString(unwrap(processor.args[0] ?? null), 'name'))
        : undefined;
    const processMethods: string[] = [];
    this.entityClass(classDecorators, name, id, anchor, cls);

    const body = cls.childForFieldName('body');
    if (!body) return;
    const fields = this.classFieldTypes(body);
    const classScope = new Scope(this.fileScope, false, fields);
    const inner: NodeScope = { parentId: id, prefix: qualifiedName };
    let decorators: SyntaxNode[] = [];
    for (const member of namedChildren(body)) {
      if (member.type === 'decorator') {
        decorators.push(member);
        continue;
      }
      const from = decorators[0] ?? member;
      const memberDecorators = decorators;
      decorators = [];
      let memberId: string | undefined;
      if (member.type === 'method_definition') {
        const memberNameText = memberName(member.childForFieldName('name'));
        if (memberNameText) memberId = this.addFunction('method', memberNameText, inner, from, member, member, classScope);
      } else if (member.type === 'public_field_definition' || member.type === 'field_definition') {
        const key = member.childForFieldName('name') ?? member.childForFieldName('property');
        const memberNameText = memberName(key);
        const value = member.childForFieldName('value');
        const fn = functionValue(value);
        if (memberNameText && fn) memberId = this.addFunction('method', memberNameText, inner, from, member, fn, classScope);
        else this.visit(value, id, classScope);
      } else if (member.type === 'class_static_block') {
        this.visit(member, id, classScope);
      }
      for (const d of memberDecorators) this.decorator(d, memberId ?? id, classScope);
      if (memberId && member.type === 'method_definition' && !this.ctx.isTest && (controller || isResolver)) {
        const methodName = memberName(member.childForFieldName('name'));
        if (methodName) this.nestEntryPoints(memberDecorators, { className: qualifiedName, methodName, classId: id, prefix: controllerPrefix, isResolver });
      }
      if (memberId && processorQueue && member.type === 'method_definition') {
        const methodName = memberName(member.childForFieldName('name'));
        const isProcess = memberDecorators.some((d) => decoratorCall(d)?.name === 'Process') || methodName === 'process';
        if (methodName && isProcess) processMethods.push(methodName);
      }
    }
    if (processorQueue && processMethods.length > 0) {
      const routeName = `QUEUE ${processorQueue}`;
      const from = decoratorsBefore.find((d) => decoratorCall(d)?.name === 'Processor') ?? cls;
      const routeId = this.ctx.addSymbol({ kind: 'route', name: routeName, qualifiedName: routeName, from, parentId: id, doc: undefined });
      for (const m of processMethods) this.ctx.addRef(routeId, { head: { type: 'typed', typeName: qualifiedName }, path: [m] }, 'handler', from);
    }
  }

  /**
   * Firebase Functions: `export const api = onRequest(app)`, `exports.x = functions.firestore.document('a/{id}').onCreate(fn)`.
   * Chỉ khi file import `firebase-functions`. Handler là tham số cuối: tên hàm thì nối `handles`, hàm viết tại chỗ
   * thì lời gọi bên trong thuộc về điểm vào.
   */
  private firebaseEntry(exportName: string, call: SyntaxNode, anchor: SyntaxNode, scope: NodeScope): boolean {
    if (this.ctx.isTest || !this.ctx.facts.imports.some((i) => i.source.startsWith('firebase-functions'))) return false;
    const qualifiedName = firebaseEntryName(call, exportName);
    if (!qualifiedName) return false;
    const routeId = this.ctx.addSymbol({ kind: 'route', name: qualifiedName, qualifiedName, from: anchor, parentId: scope.parentId, doc: docFor(anchor) });
    const args = namedChildren(call.childForFieldName('arguments') ?? call).filter((a) => a.type !== 'comment');
    const handler = unwrap(args[args.length - 1] ?? null);
    if (handler?.type === 'identifier' || handler?.type === 'member_expression') this.ref(routeId, handler, 'handler', this.fileScope);
    else if (handler) this.visit(handler, routeId, this.fileScope);
    return true;
  }

  /** Route theo đường dẫn file (Next.js, SvelteKit, Nuxt, Vercel, Netlify): handler là export của file. */
  fileRoutes(root: SyntaxNode): void {
    if (this.ctx.isTest) return;
    const rule = fileRouteOf(this.ctx.file);
    if (!rule) return;
    // tên export -> câu lệnh export và tên cục bộ của hàm xử lý
    const exported = new Map<string, { stmt: SyntaxNode; local: string }>();
    const localOf = (name: string) => this.ctx.facts.exports.find((e) => e.exported === name)?.local ?? name;
    for (const stmt of namedChildren(root)) {
      if (stmt.type === 'export_statement') {
        if (stmt.children.some((c) => c?.type === 'default')) {
          exported.set('default', { stmt, local: localOf('default') });
          continue;
        }
        const decl = stmt.childForFieldName('declaration');
        const names: string[] = [];
        if (decl?.type === 'function_declaration' || decl?.type === 'generator_function_declaration') {
          const n = decl.childForFieldName('name')?.text;
          if (n) names.push(n);
        } else if (decl?.type === 'lexical_declaration' || decl?.type === 'variable_declaration') {
          for (const d of namedChildren(decl)) {
            const n = d.type === 'variable_declarator' ? d.childForFieldName('name') : null;
            if (n?.type === 'identifier') names.push(n.text);
          }
        } else {
          for (const spec of stmt.descendantsOfType('export_specifier')) {
            const alias = spec?.childForFieldName('alias')?.text ?? spec?.childForFieldName('name')?.text;
            if (alias) names.push(alias);
          }
        }
        for (const n of names) exported.set(n, { stmt, local: localOf(n) });
      } else if (stmt.type === 'expression_statement') {
        // CommonJS: module.exports = fn | exports.handler = fn | module.exports.handler = fn
        const expr = unwrap(stmt.namedChild(0));
        if (expr?.type !== 'assignment_expression') continue;
        const left = expr.childForFieldName('left')?.text.replace(/\s+/g, '');
        const right = unwrap(expr.childForFieldName('right'));
        if (left === 'module.exports') {
          exported.set('default', { stmt, local: right?.type === 'identifier' ? right.text : localOf('default') });
        } else {
          const named = /^(?:module\.)?exports\.([A-Za-z_$][\w$]*)$/.exec(left ?? '');
          if (named?.[1]) exported.set(named[1], { stmt, local: right?.type === 'identifier' ? right.text : localOf(named[1]) });
        }
      }
    }
    const add = (verb: string, name: string) => {
      const hit = exported.get(name);
      if (!hit) return;
      const qualifiedName = `${verb} ${rule.path}`;
      const routeId = this.ctx.addSymbol({ kind: 'route', name: qualifiedName, qualifiedName, from: hit.stmt, parentId: this.ctx.fileNodeId, doc: docFor(hit.stmt) });
      this.ctx.addRef(routeId, { head: { type: 'name', name: hit.local }, path: [] }, 'handler', hit.stmt);
    };
    if (rule.style === 'named') {
      for (const verb of HTTP_EXPORTS) add(verb, verb);
    } else {
      add(rule.verb, exported.has('default') || !rule.alsoNamed ? 'default' : rule.alsoNamed);
    }
  }

  /**
   * Class ánh xạ tới bảng/collection: TypeORM/MikroORM `@Entity('x')` (mặc định snake_case tên class),
   * NestJS Mongoose `@Schema({ collection })` (mặc định số nhiều), Objection/Sequelize `static tableName = 'x'`.
   */
  private entityClass(decorators: DecoratorCall[], name: string, classId: string, anchor: SyntaxNode, cls: SyntaxNode): void {
    const startLine = startLineOf(anchor);
    const endLine = endLineOf(cls);
    const entity = decorators.find((d) => d.name === 'Entity' || d.name === 'ViewEntity');
    if (entity) {
      const arg = entity.args[0];
      const tableName = stringLiteralValue(unwrap(arg ?? null)) ?? optionString(arg, 'name') ?? optionString(arg, 'tableName') ?? snakeCase(name);
      this.ctx.facts.tables.push({ name: tableName, startLine, endLine, source: 'orm', classId, store: 'typeorm' });
      return;
    }
    const schema = decorators.find((d) => d.name === 'Schema');
    if (schema && this.ctx.facts.imports.some((i) => i.source === '@nestjs/mongoose')) {
      this.ctx.facts.tables.push({ name: optionString(schema.args[0], 'collection') ?? pluralize(name), startLine, endLine, source: 'orm', classId, store: 'mongoose' });
      return;
    }
    const body = cls.childForFieldName('body');
    for (const member of body ? namedChildren(body) : []) {
      if (member.type !== 'public_field_definition' && member.type !== 'field_definition') continue;
      if (!/^\s*static\b/.test(member.text) || memberName(member.childForFieldName('name') ?? member.childForFieldName('property')) !== 'tableName') continue;
      const value = stringLiteralValue(member.childForFieldName('value'));
      if (value) this.ctx.facts.tables.push({ name: value, startLine, endLine, source: 'orm', classId, store: 'objection' });
    }
  }

  /** Sequelize: `User.init({...}, { sequelize, tableName: 'users' })` với User là class trong file. */
  private sequelizeInit(call: SyntaxNode): void {
    const fn = call.childForFieldName('function');
    if (fn?.type !== 'member_expression' || fn.childForFieldName('property')?.text !== 'init') return;
    const cls = fn.childForFieldName('object');
    if (cls?.type !== 'identifier' || !/^[A-Z]/.test(cls.text)) return;
    const list = namedChildren(call.childForFieldName('arguments') ?? call).filter((a) => a.type !== 'comment');
    const options = unwrap(list[1] ?? null);
    if (options?.type !== 'object' || !options.text.includes('sequelize')) return;
    const classNode = this.ctx.nodes.find((n) => n.kind === 'class' && n.qualifiedName === cls.text);
    if (!classNode) return;
    const tableName = optionString(options, 'tableName') ?? pluralize(optionString(options, 'modelName') ?? cls.text);
    this.ctx.facts.tables.push({ name: tableName, startLine: classNode.startLine, endLine: classNode.endLine, source: 'orm', classId: classNode.id, store: 'sequelize' });
  }

  /** Route NestJS: `@Controller('orders')` + `@Get(':id')` -> `GET /orders/:id`, xử lý bởi method đó. */
  private nestEntryPoints(
    decorators: SyntaxNode[],
    owner: { className: string; methodName: string; classId: string; prefix: string | undefined; isResolver: boolean },
  ): void {
    for (const d of decorators) {
      const call = decoratorCall(d);
      if (!call) continue;
      let qualifiedName: string | undefined;
      const http = NEST_HTTP[call.name];
      const other = NEST_OTHER[call.name];
      if (http && owner.prefix !== undefined) {
        qualifiedName = `${http} ${joinRoutePath(owner.prefix, decoratorPath(call.args[0]))}`;
      } else if (other && (other === 'MESSAGE' || other === 'EVENT') && owner.prefix !== undefined) {
        const pattern = stringLiteralValue(unwrap(call.args[0] ?? null)) ?? unwrap(call.args[0] ?? null)?.text;
        if (pattern) qualifiedName = `${other} ${pattern}`;
      } else if (other && owner.isResolver && other !== 'MESSAGE' && other !== 'EVENT') {
        // GraphQL: tên field là tên method, trừ khi có `{ name: '...' }`.
        const opts = unwrap(call.args.find((a) => unwrap(a)?.type === 'object') ?? null);
        let name = owner.methodName;
        for (const pair of opts ? namedChildren(opts) : []) {
          if (pair.type === 'pair' && memberName(pair.childForFieldName('key')) === 'name') name = stringLiteralValue(pair.childForFieldName('value')) ?? name;
        }
        qualifiedName = `${other} ${name}`;
      }
      if (!qualifiedName) continue;
      const routeId = this.ctx.addSymbol({ kind: 'route', name: qualifiedName, qualifiedName, from: d, parentId: owner.classId, doc: undefined });
      this.ctx.addRef(routeId, { head: { type: 'typed', typeName: owner.className }, path: [owner.methodName] }, 'handler', d);
    }
  }

  /** Kiểu của field: khai báo field, tham số constructor có modifier, `this.x = new T()`. */
  private classFieldTypes(body: SyntaxNode): Map<string, string | undefined> {
    const fields = new Map<string, string | undefined>();
    for (const member of namedChildren(body)) {
      if (member.type === 'public_field_definition' || member.type === 'field_definition') {
        const name = memberName(member.childForFieldName('name') ?? member.childForFieldName('property'));
        if (!name) continue;
        fields.set(name, typeFromAnnotation(member.childForFieldName('type')) ?? typeFromValue(member.childForFieldName('value')));
        const entity = repoEntityFromAnnotation(member.childForFieldName('type'));
        if (entity) this.repoFields.set(name, entity);
      } else if (member.type === 'method_definition' && member.childForFieldName('name')?.text === 'constructor') {
        const params = member.childForFieldName('parameters');
        for (const p of params ? namedChildren(params) : []) {
          const hasModifier = namedChildren(p).some((c) => c.type === 'accessibility_modifier' || c.type === 'override_modifier') || /^\s*readonly\b/.test(p.text);
          const pattern = p.childForFieldName('pattern');
          if (hasModifier && pattern?.type === 'identifier') {
            fields.set(pattern.text, typeFromAnnotation(p.childForFieldName('type')));
            const entity = repoEntityFromAnnotation(p.childForFieldName('type'));
            if (entity) this.repoFields.set(pattern.text, entity);
          }
        }
      }
    }
    for (const asg of body.descendantsOfType('assignment_expression')) {
      const left = asg?.childForFieldName('left');
      if (!asg || left?.type !== 'member_expression' || left.childForFieldName('object')?.type !== 'this') continue;
      const name = left.childForFieldName('property')?.text;
      const type = typeFromValue(asg.childForFieldName('right'));
      if (name && type && !fields.get(name)) fields.set(name, type);
    }
    return fields;
  }

  private decorator(d: SyntaxNode, fromId: string, scope: Scope): void {
    const expr = d.namedChild(0);
    if (!expr) return;
    if (expr.type === 'call_expression') {
      this.ref(fromId, expr.childForFieldName('function'), 'decorator', scope);
      this.visit(expr.childForFieldName('arguments'), fromId, scope);
    } else {
      this.ref(fromId, expr, 'decorator', scope);
    }
  }

  private addFunction(
    kind: 'function' | 'method',
    name: string,
    scope: NodeScope,
    anchor: SyntaxNode,
    end: SyntaxNode,
    fn: SyntaxNode,
    outer: Scope = this.fileScope,
  ): string {
    // Doc nằm trên decorator đầu tiên (nếu có) hoặc trên chính node.
    const id = this.ctx.addSymbol({
      kind,
      name,
      qualifiedName: join(scope.prefix, name),
      from: anchor,
      to: end,
      parentId: scope.parentId,
      doc: docFor(anchor),
    });
    const local = new Scope(outer, false);
    addParams(fn, local);
    const body = fn.childForFieldName('body');
    if (body) {
      addLocals(body, local);
      // Hàm lồng không tạo node; lời gọi bên trong thuộc hàm này. Route đăng ký bên trong vẫn được nhận.
      this.visit(body, id, local);
    }
    return id;
  }
}

export const typescriptAdapter: LanguageAdapter = {
  id: 'typescript',
  extensions: ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'],
  grammarFor(path: string): string {
    // Grammar TS không đọc được JSX nên .tsx dùng grammar riêng; JS/JSX dùng grammar JavaScript (có JSX).
    if (/\.(ts|mts|cts)$/i.test(path)) return 'tree-sitter-typescript.wasm';
    if (/\.tsx$/i.test(path)) return 'tree-sitter-tsx.wasm';
    return 'tree-sitter-javascript.wasm';
  },
  prepareSource(source, path) {
    // Chỉ TypeScript: với JS, `a < b > \`x\`` là phép so sánh, không được đụng.
    return /\.(ts|tsx|mts|cts)$/i.test(path) ? prepareTypeScriptSource(source) : source;
  },
  extract(root, ctx) {
    const walker = new TsWalker(ctx, root);
    walker.statements(root, { parentId: ctx.fileNodeId, prefix: '' });
    walker.fileRoutes(root);
  },
};
