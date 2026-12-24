import { namedChildren, startLineOf, endLineOf, type ExtractContext, type LanguageAdapter } from './adapter.js';
import { literalString, templatePath } from './common.js';
import type { OutboundFact, Ref, RefHead } from './facts.js';
import { joinRoutePath } from './routePath.js';
import { sqlTablesInString } from './sql.js';
import { cleanJsComment } from './text.js';
import { snakeCase } from './tsDb.js';
import type { SyntaxNode } from './treeSitter.js';

/**
 * Kotlin: class/interface/object/companion, hàm (kể cả hàm mở rộng `fun Route.x()`), package + import.
 * Route: Spring (giống Java), Ktor (`routing { route("/api") { get("/x") { } } }`, gọi sang `fun Route.orders()` ở file khác).
 * DB: JPA `@Entity`/`@Table`, Spring Data repository, Room (`@Entity(tableName)`, `@Dao` + `@Query`/`@Insert`),
 * Exposed (`object Users : Table("users")`), SQL trong chuỗi.
 * Ra ngoài: RestTemplate, WebClient, Ktor client, Retrofit, Feign, KafkaTemplate.
 *
 * Grammar Kotlin (tree-sitter-wasms) tách annotation của class ở đầu file thành node riêng đứng trước class
 * (`@RequestMapping("/x")` + xuống dòng + `class`), nên annotation và KDoc được đọc từ chính văn bản phía trên khai báo.
 */

const SPRING_MAPPINGS: Record<string, string | undefined> = {
  GetMapping: 'GET', PostMapping: 'POST', PutMapping: 'PUT', DeleteMapping: 'DELETE', PatchMapping: 'PATCH', RequestMapping: undefined,
};
const HTTP_VERBS = new Set(['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS']);
const KTOR_VERBS = new Set(['get', 'post', 'put', 'delete', 'patch', 'head', 'options']);
const LISTENERS: Record<string, { kind: string; keys: string[] }> = {
  KafkaListener: { kind: 'KAFKA', keys: ['topics', 'value'] },
  RabbitListener: { kind: 'QUEUE', keys: ['queues', 'value'] },
  JmsListener: { kind: 'QUEUE', keys: ['destination', 'value'] },
  SqsListener: { kind: 'SQS', keys: ['value', 'queueNames'] },
};
const REPO_BASES = /^(JpaRepository|CrudRepository|PagingAndSortingRepository|ListCrudRepository|MongoRepository|ReactiveCrudRepository|ReactiveMongoRepository|R2dbcRepository|CoroutineCrudRepository|CoroutineSortingRepository|Repository)$/;
const REPO_READ = /^(find|get|read|query|count|exists|search|stream|load|select|list|all)/;
const REPO_WRITE = /^(save|delete|insert|update|remove|persist|merge|flush|create|upsert|truncate)/;
const EXPOSED_TABLES = /^(Table|IdTable|IntIdTable|LongIdTable|UUIDTable|UIntIdTable|ULongIdTable|CompositeIdTable)$/;
const EXPOSED_READ = new Set(['select', 'selectAll', 'slice', 'selectBatched', 'exists']);
const EXPOSED_WRITE = new Set(['insert', 'insertAndGetId', 'insertIgnore', 'batchInsert', 'update', 'upsert', 'replace', 'deleteWhere', 'deleteAll', 'deleteIgnoreWhere', 'batchUpsert']);
const ROOM_WRITES = new Set(['Insert', 'Update', 'Delete', 'Upsert']);
const REST_TEMPLATE: Record<string, string> = {
  getForObject: 'GET', getForEntity: 'GET', postForObject: 'POST', postForEntity: 'POST', postForLocation: 'POST', put: 'PUT',
  delete: 'DELETE', patchForObject: 'PATCH',
};
const URL_INTERP = /\$\{[^}]*\}|\$\w+|\{[^}]*\}/;

interface Annotation {
  name: string;
  /** Đối số dạng văn bản: `value` cho đối số không tên. */
  args: Map<string, string>;
}

interface ClassCtx {
  id: string;
  qn: string;
  fields: Map<string, string>;
  members: Set<string>;
  feign?: string;
  retrofit: boolean;
}

interface FnCtx {
  id: string;
  qn: string;
}

type Scope = Map<string, string | undefined>;

/** Tách các annotation trong một đoạn văn bản: `@A`, `@a.b.C(x = "y", ["z"])`, `@field:Id`. */
function parseAnnotations(text: string): Annotation[] {
  const out: Annotation[] = [];
  const re = /@(?:\w+:)?([A-Za-z_][\w.]*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const name = (m[1] ?? '').split('.').pop() ?? '';
    const args = new Map<string, string>();
    let i = re.lastIndex;
    if (text[i] === '(') {
      const end = balanced(text, i);
      for (const piece of splitTop(text.slice(i + 1, end))) {
        const kv = /^\s*(\w+)\s*=\s*([\s\S]*)$/.exec(piece);
        if (kv && !/^\s*"/.test(piece)) args.set(kv[1] ?? 'value', kv[2] ?? '');
        else if (piece.trim()) args.set(args.has('value') ? `#${args.size}` : 'value', piece);
      }
      i = end + 1;
      re.lastIndex = i;
    }
    out.push({ name, args });
  }
  return out;
}

/** Vị trí dấu `)` khớp với `(` tại `open` (bỏ qua chuỗi). */
function balanced(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === '\\') i++;
    } else if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return text.length;
}

function splitTop(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === '\\') i++;
    } else if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (c === ',' && depth === 0) {
      out.push(text.slice(start, i));
      start = i + 1;
    }
  }
  out.push(text.slice(start));
  return out;
}

/** Các chuỗi hằng (không nội suy) trong giá trị của khoá đầu tiên có mặt. */
function annStrings(a: Annotation | undefined, ...keys: string[]): string[] {
  if (!a) return [];
  for (const k of keys) {
    const v = a.args.get(k);
    if (v === undefined) continue;
    return [...v.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1] ?? '').filter((s) => !s.includes('$'));
  }
  return [];
}

function userTypeName(node: SyntaxNode | null | undefined): string | undefined {
  if (!node) return undefined;
  if (node.type === 'nullable_type') return userTypeName(node.namedChildren[0]);
  if (node.type !== 'user_type') return undefined;
  const ids = namedChildren(node).filter((c) => c.type === 'type_identifier').map((c) => c.text);
  return ids.length > 0 ? ids.join('.') : undefined;
}

/** Tham số kiểu đầu tiên: `JpaRepository<Order, Long>` -> Order. */
function firstTypeArg(node: SyntaxNode | null | undefined): string | undefined {
  const args = node?.type === 'user_type' ? namedChildren(node).find((c) => c.type === 'type_arguments') : undefined;
  const proj = args ? namedChildren(args)[0] : undefined;
  return userTypeName(proj ? namedChildren(proj).find((c) => c.type === 'user_type' || c.type === 'nullable_type') : undefined);
}

/** Chuỗi Kotlin: giá trị hằng, hoặc mẫu thô (nội suy giữ nguyên `$x`) để dựng đường dẫn. */
function rawString(node: SyntaxNode | null | undefined): string | undefined {
  if (node?.type !== 'string_literal') return undefined;
  const lit = literalString(node);
  if (lit !== undefined) return lit;
  return node.text.replace(/^"""|"""$/g, '').replace(/^"|"$/g, '');
}

function constString(node: SyntaxNode | null | undefined): string | undefined {
  if (node?.type !== 'string_literal') return undefined;
  if (namedChildren(node).some((c) => c.type !== 'string_content' && c.type !== 'escape_sequence')) return undefined;
  return literalString(node) ?? node.text.replace(/^"""|"""$/g, '').replace(/^"|"$/g, '');
}

/** Biểu thức của một `value_argument` (bỏ tên đối số). */
function argExpr(arg: SyntaxNode | undefined): SyntaxNode | undefined {
  if (!arg) return undefined;
  const kids = namedChildren(arg);
  return kids[kids.length - 1];
}

interface CallParts {
  fn: SyntaxNode;
  args: SyntaxNode[];
  lambda?: SyntaxNode;
  suffix?: SyntaxNode;
}

/** `f(a) { }` là call_expression lồng: gộp đối số và lambda về một lời gọi. */
function callParts(call: SyntaxNode): CallParts | undefined {
  const kids = namedChildren(call);
  const callee = kids[0];
  const suffix = kids.find((c) => c.type === 'call_suffix');
  if (!callee) return undefined;
  const argsOf = (s: SyntaxNode | undefined) => {
    const va = s ? namedChildren(s).find((c) => c.type === 'value_arguments') : undefined;
    return va ? namedChildren(va).filter((c) => c.type === 'value_argument') : [];
  };
  const lambdaOf = (s: SyntaxNode | undefined) => {
    const al = s ? namedChildren(s).find((c) => c.type === 'annotated_lambda') : undefined;
    return al ? namedChildren(al).find((c) => c.type === 'lambda_literal') : undefined;
  };
  const lambda = lambdaOf(suffix);
  if (callee.type === 'call_expression' && lambda && argsOf(suffix).length === 0) {
    const inner = callParts(callee);
    if (inner && !inner.lambda) return { fn: inner.fn, args: inner.args, lambda, ...(suffix ? { suffix } : {}) };
  }
  return { fn: callee, args: argsOf(suffix), ...(lambda ? { lambda } : {}), ...(suffix ? { suffix } : {}) };
}

class KotlinWalker {
  private readonly imports = new Map<string, string>();
  private readonly lines: string[];
  private ktor = false;
  private fn: FnCtx | undefined;
  private readonly prefixes: string[] = [];
  private routing = 0;

  constructor(
    private readonly ctx: ExtractContext,
    private readonly root: SyntaxNode,
  ) {
    this.lines = root.text.split('\n');
  }

  run(): void {
    let pkg = '';
    for (const node of namedChildren(this.root)) {
      if (node.type === 'package_header') pkg = namedChildren(node).find((c) => c.type === 'identifier')?.text.replace(/\s+/g, '') ?? '';
      else if (node.type === 'import_list') {
        for (const h of namedChildren(node)) if (h.type === 'import_header') this.importDecl(h);
      } else if (node.type === 'import_header') this.importDecl(node);
    }
    this.ctx.facts.package = pkg;
    this.declarations(this.root, this.ctx.fileNodeId, undefined);
  }

  private importDecl(node: SyntaxNode): void {
    const name = namedChildren(node).find((c) => c.type === 'identifier')?.text.replace(/\s+/g, '') ?? '';
    if (!name) return;
    if (name.startsWith('io.ktor')) this.ktor = true;
    const line = startLineOf(node);
    if (namedChildren(node).some((c) => c.type === 'wildcard_import')) {
      this.ctx.facts.imports.push({ local: '*', source: name, imported: '*', line });
      return;
    }
    const parts = name.split('.');
    const last = parts[parts.length - 1] ?? name;
    const alias = namedChildren(node).find((c) => c.type === 'import_alias');
    const local = alias ? (namedChildren(alias).find((c) => c.type === 'type_identifier' || c.type === 'simple_identifier')?.text ?? last) : last;
    this.imports.set(local, name);
    this.ctx.facts.imports.push({ local, source: parts.slice(0, -1).join('.'), imported: last, line });
  }

  /** Văn bản annotation phía trên khai báo (kể cả phần grammar tách ra thành node đứng trước) + modifiers. */
  private annotationsOf(node: SyntaxNode): { anns: Annotation[]; top: SyntaxNode } {
    let text = namedChildren(node).find((c) => c.type === 'modifiers')?.text ?? '';
    let top = node;
    let prev = node.previousNamedSibling;
    while (prev && /^\s*@/.test(prev.text) && (prev.type === 'prefix_expression' || prev.type === 'annotation' || prev.type === 'annotated_lambda') && prev.endPosition.row >= top.startPosition.row - 1) {
      text = `${prev.text}\n${text}`;
      top = prev;
      prev = prev.previousNamedSibling;
    }
    return { anns: parseAnnotations(text), top };
  }

  /** KDoc / chuỗi `//` ngay trên dòng `row` (bỏ qua các dòng annotation). */
  private docAbove(row: number): string | undefined {
    let r = row - 1;
    while (r >= 0 && /^\s*@/.test(this.lines[r] ?? '')) r--;
    const line = (this.lines[r] ?? '').trim();
    if (line.endsWith('*/')) {
      let s = r;
      while (s >= 0 && !(this.lines[s] ?? '').includes('/*')) s--;
      const block = this.lines.slice(Math.max(s, 0), r + 1).join('\n').trim();
      return block.startsWith('/**') ? cleanJsComment(block.slice(block.indexOf('/**'))) : undefined;
    }
    const out: string[] = [];
    while (r >= 0 && /^\s*\/\//.test(this.lines[r] ?? '')) out.unshift((this.lines[r--] ?? '').trim());
    return out.length > 0 ? cleanJsComment(out.join('\n')) : undefined;
  }

  private declarations(container: SyntaxNode, parentId: string, cls: ClassCtx | undefined): void {
    for (const c of namedChildren(container)) {
      if (c.type === 'class_declaration' || c.type === 'object_declaration') this.classDecl(c, parentId, cls);
      else if (c.type === 'function_declaration') this.functionDecl(c, parentId, cls);
      else if (c.type === 'companion_object' && cls) {
        const body = namedChildren(c).find((k) => k.type === 'class_body');
        if (body) this.declarations(body, cls.id, cls);
      } else if (c.type === 'property_declaration' || c.type === 'anonymous_initializer') {
        this.visit(c, parentId, new Map(), cls);
      } else if (c.type === 'statements') this.declarations(c, parentId, cls);
      else if (!cls && c.type !== 'package_header' && c.type !== 'import_list' && c.type !== 'import_header' && c.type !== 'prefix_expression') {
        // Script `.kts`: câu lệnh ở cấp file.
        this.visit(c, parentId, new Map(), cls);
      }
    }
  }

  private classDecl(node: SyntaxNode, parentId: string, outer: ClassCtx | undefined): void {
    const name = namedChildren(node).find((c) => c.type === 'type_identifier')?.text;
    if (!name) return;
    const qn = outer ? `${outer.qn}.${name}` : name;
    const { anns, top } = this.annotationsOf(node);
    const doc = this.docAbove(top.startPosition.row);
    const id = this.ctx.addSymbol({ kind: 'class', name, qualifiedName: qn, from: node, parentId, ...(doc ? { doc } : {}) });
    const ann = (n: string) => anns.find((a) => a.name === n);
    const isInterface = node.children.some((c) => c?.type === 'interface');
    const cls: ClassCtx = { id, qn, fields: new Map(), members: new Set(), retrofit: false };

    for (const d of namedChildren(node).filter((c) => c.type === 'delegation_specifier')) {
      const inv = namedChildren(d).find((c) => c.type === 'constructor_invocation');
      const ut = inv ? namedChildren(inv).find((c) => c.type === 'user_type') : namedChildren(d).find((c) => c.type === 'user_type');
      const base = userTypeName(ut);
      if (!base) continue;
      this.ctx.addRef(id, this.typeRef(base), 'extends', d);
      const entity = firstTypeArg(ut);
      if (entity && REPO_BASES.test(base.split('.').pop() ?? '')) (this.ctx.facts.modelAliases ??= []).push({ owner: id, entity: this.typeRef(entity) });
      // Exposed: object Users : Table("users")
      if (EXPOSED_TABLES.test(base.split('.').pop() ?? '') && node.type === 'object_declaration') {
        const va = inv ? namedChildren(inv).find((c) => c.type === 'value_arguments') : undefined;
        const table = constString(argExpr(va ? namedChildren(va)[0] : undefined)) ?? snakeCase(name.replace(/Table$/, ''));
        this.ctx.facts.tables.push({ name: table, startLine: startLineOf(node), endLine: endLineOf(node), source: 'orm', classId: id, store: 'exposed' });
      }
    }
    this.entity(anns, name, id, node);

    const feign = ann('FeignClient');
    if (feign) cls.feign = annStrings(feign, 'path')[0] ?? '';
    const springPrefix = annStrings(ann('RequestMapping'), 'value', 'path')[0];
    const isWeb = !!(ann('RestController') || ann('Controller') || springPrefix !== undefined);
    const web = { isWeb, classPrefix: springPrefix ?? '' };

    // Field: tham số val/var của constructor chính, property trong thân class.
    const ctor = namedChildren(node).find((c) => c.type === 'primary_constructor');
    for (const p of ctor ? namedChildren(ctor).filter((c) => c.type === 'class_parameter') : []) {
      const n = namedChildren(p).find((c) => c.type === 'simple_identifier')?.text;
      const t = userTypeName(namedChildren(p).find((c) => c.type === 'user_type' || c.type === 'nullable_type'));
      if (n && t) cls.fields.set(n, t);
    }
    const body = namedChildren(node).find((c) => c.type === 'class_body' || c.type === 'enum_class_body');
    const members = body ? namedChildren(body) : [];
    for (const m of members) {
      if (m.type === 'property_declaration') {
        const v = namedChildren(m).find((c) => c.type === 'variable_declaration');
        const n = v ? namedChildren(v).find((c) => c.type === 'simple_identifier')?.text : undefined;
        const t = userTypeName(v ? namedChildren(v).find((c) => c.type === 'user_type' || c.type === 'nullable_type') : undefined) ?? this.constructedType(namedChildren(m).find((c) => c.type === 'call_expression'));
        if (n && t) cls.fields.set(n, t);
      } else if (m.type === 'function_declaration') {
        const n = namedChildren(m).find((c) => c.type === 'simple_identifier')?.text;
        if (n) cls.members.add(n);
      } else if (m.type === 'companion_object') {
        const cb = namedChildren(m).find((c) => c.type === 'class_body');
        for (const f of cb ? namedChildren(cb) : []) {
          const n = f.type === 'function_declaration' ? namedChildren(f).find((c) => c.type === 'simple_identifier')?.text : undefined;
          if (n) cls.members.add(n);
        }
      }
    }
    cls.retrofit = isInterface && members.some((m) => m.type === 'function_declaration' && parseAnnotations(namedChildren(m).find((c) => c.type === 'modifiers')?.text ?? '').some((a) => HTTP_VERBS.has(a.name) && a.args.has('value')));
    for (const m of members) {
      if (m.type === 'function_declaration') this.functionDecl(m, id, cls, web);
      else if (m.type === 'class_declaration' || m.type === 'object_declaration') this.classDecl(m, id, cls);
      else if (m.type === 'companion_object') {
        const cb = namedChildren(m).find((c) => c.type === 'class_body');
        if (cb) this.declarations(cb, id, cls);
      } else if (m.type === 'property_declaration' || m.type === 'anonymous_initializer' || m.type === 'enum_entry') {
        this.visit(m, id, new Map(), cls);
      } else if (m.type === 'secondary_constructor') {
        this.visit(m, id, new Map(), cls);
      }
    }
  }

  /** JPA `@Entity` (+ `@Table(name)`), Room `@Entity(tableName)`, MongoDB `@Document`. */
  private entity(anns: Annotation[], name: string, classId: string, node: SyntaxNode): void {
    const find = (n: string) => anns.find((a) => a.name === n);
    const entity = find('Entity');
    const doc = find('Document');
    let table: string | undefined;
    let store = 'jpa';
    if (entity) {
      const room = annStrings(entity, 'tableName')[0];
      if (room !== undefined || entity.args.has('tableName')) store = 'room';
      table = room ?? annStrings(find('Table'), 'name', 'value')[0] ?? annStrings(entity, 'name')[0] ?? snakeCase(name);
      if (store === 'room' && !room) table = name;
    } else if (find('Table') && annStrings(find('Table'), 'name', 'value').length > 0) {
      table = annStrings(find('Table'), 'name', 'value')[0];
    } else if (doc) {
      table = annStrings(doc, 'collection', 'value')[0] ?? name.charAt(0).toLowerCase() + name.slice(1);
      store = 'mongodb';
    }
    if (table) this.ctx.facts.tables.push({ name: table, startLine: startLineOf(node), endLine: endLineOf(node), source: 'orm', classId, store });
  }

  private functionDecl(node: SyntaxNode, parentId: string, cls: ClassCtx | undefined, web?: { isWeb: boolean; classPrefix: string }): void {
    const kids = namedChildren(node);
    const nameNode = kids.find((c) => c.type === 'simple_identifier');
    if (!nameNode) return;
    const name = nameNode.text;
    // Hàm mở rộng `fun Route.orders()`: loại nhận đứng trước tên.
    const receiver = kids.find((c) => (c.type === 'user_type' || c.type === 'nullable_type') && c.startIndex < nameNode.startIndex);
    const qn = cls ? `${cls.qn}.${name}` : name;
    const { anns, top } = this.annotationsOf(node);
    const doc = this.docAbove(top.startPosition.row);
    const id = this.ctx.addSymbol({ kind: cls ? 'method' : 'function', name, qualifiedName: qn, from: node, parentId, ...(doc ? { doc } : {}) });
    const scope: Scope = new Map();
    const params = kids.find((c) => c.type === 'function_value_parameters');
    const paramTypes: string[] = [];
    for (const p of params ? namedChildren(params).filter((c) => c.type === 'parameter') : []) {
      const n = namedChildren(p).find((c) => c.type === 'simple_identifier')?.text;
      const t = userTypeName(namedChildren(p).find((c) => c.type === 'user_type' || c.type === 'nullable_type'));
      if (n) scope.set(n, t);
      if (t) paramTypes.push(t);
    }
    if (cls && web && !this.ctx.isTest && cls.feign === undefined && !cls.retrofit) this.entryPoints(anns, id, node, cls, web);
    if (cls?.feign !== undefined || cls?.retrofit) this.clientCall(anns, id, node, cls.feign ?? '');
    for (const a of anns) {
      if (a.name === 'Query') for (const q of annStrings(a, 'value')) this.sql(q, id, node);
      // Room: @Insert fun add(o: Order)
      if (ROOM_WRITES.has(a.name) && paramTypes[0]) this.ctx.addDb(id, 'writes', { type: 'model', ref: { head: { type: 'typed', typeName: paramTypes[0] }, path: [] } }, node);
    }
    const saved = { fn: this.fn, routing: this.routing };
    this.fn = { id, qn };
    const recv = userTypeName(receiver);
    this.routing = recv && /^(Route|Routing|Application)$/.test(recv) ? 1 : 0;
    this.visit(kids.find((c) => c.type === 'function_body') ?? null, id, scope, cls);
    this.fn = saved.fn;
    this.routing = saved.routing;
  }

  private entryPoints(anns: Annotation[], methodId: string, m: SyntaxNode, cls: ClassCtx, web: { isWeb: boolean; classPrefix: string }): void {
    const add = (qualifiedName: string) => {
      const routeId = this.ctx.addSymbol({ kind: 'route', name: qualifiedName, qualifiedName, from: m, parentId: cls.id });
      this.ctx.addEdge(routeId, methodId, 'handles', m);
    };
    for (const a of anns) {
      if (a.name in SPRING_MAPPINGS && (web.isWeb || a.name !== 'RequestMapping')) {
        const paths = annStrings(a, 'value', 'path');
        let verbs = SPRING_MAPPINGS[a.name] ? [SPRING_MAPPINGS[a.name] ?? 'ANY'] : [...(a.args.get('method') ?? '').matchAll(/\b(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\b/g)].map((x) => x[1] ?? 'ANY');
        if (verbs.length === 0) verbs = ['ANY'];
        for (const p of paths.length > 0 ? paths : ['']) for (const v of verbs) add(`${v} ${joinRoutePath(web.classPrefix, p)}`);
      } else if (LISTENERS[a.name]) {
        const spec = LISTENERS[a.name];
        if (spec) for (const ch of annStrings(a, ...spec.keys)) add(`${spec.kind} ${ch}`);
      }
    }
  }

  /** Method của interface Feign / Retrofit: chính nó là lời gọi HTTP sang service khác. */
  private clientCall(anns: Annotation[], methodId: string, m: SyntaxNode, prefix: string): void {
    for (const a of anns) {
      let verb: string | undefined;
      if (a.name in SPRING_MAPPINGS) verb = SPRING_MAPPINGS[a.name] ?? /\b(GET|POST|PUT|DELETE|PATCH)\b/.exec(a.args.get('method') ?? '')?.[1] ?? 'GET';
      else if (HTTP_VERBS.has(a.name)) verb = a.name;
      if (!verb) continue;
      for (const p of annStrings(a, 'value', 'path')) {
        const url = templatePath(joinRoutePath(prefix, p.replace(/^(?!\/|https?:)/, '/')), URL_INTERP);
        if (url) this.ctx.facts.outbound.push({ from: methodId, line: startLineOf(m), http: { method: verb, path: url.path, prefixUnknown: true } });
      }
    }
  }

  private typeRef(name: string): Ref {
    const [head = name, ...path] = name.split('.');
    return { head: { type: 'name', name: head }, path };
  }

  /** `OrderService()` -> OrderService (lời gọi constructor: tên viết hoa). */
  private constructedType(call: SyntaxNode | undefined): string | undefined {
    if (call?.type !== 'call_expression') return undefined;
    const callee = namedChildren(call)[0];
    return callee?.type === 'simple_identifier' && /^[A-Z]/.test(callee.text) ? callee.text : undefined;
  }

  private sql(text: string, fromId: string, at: SyntaxNode): void {
    const tables = sqlTablesInString(text);
    if (!tables) return;
    for (const name of tables.reads) this.ctx.addDb(fromId, 'reads', { type: 'table', name }, at);
    for (const name of tables.writes) this.ctx.addDb(fromId, 'writes', { type: 'table', name }, at);
  }

  /** Gốc + đường dẫn của `a.b.c` (không gồm lời gọi). */
  private chain(expr: SyntaxNode, scope: Scope, cls: ClassCtx | undefined): { head: RefHead; path: string[] } | undefined {
    const path: string[] = [];
    let cur: SyntaxNode | undefined = expr;
    while (cur?.type === 'navigation_expression') {
      const kids = namedChildren(cur);
      const suffix = kids[kids.length - 1];
      const n = suffix ? namedChildren(suffix).find((c) => c.type === 'simple_identifier')?.text : undefined;
      if (!n) return undefined;
      path.unshift(n);
      cur = kids[0];
    }
    if (!cur) return undefined;
    if (cur.type === 'this_expression') {
      const ft = path[0] ? cls?.fields.get(path[0]) : undefined;
      return ft ? { head: { type: 'typed', typeName: ft }, path: path.slice(1) } : { head: { type: 'this' }, path };
    }
    if (cur.type === 'super_expression') return { head: { type: 'super' }, path };
    if (cur.type === 'simple_identifier') {
      const n = cur.text;
      if (scope.has(n)) {
        const t = scope.get(n);
        return { head: t ? { type: 'typed', typeName: t } : { type: 'local', name: n }, path };
      }
      const ft = cls?.fields.get(n);
      if (ft) return { head: { type: 'typed', typeName: ft }, path };
      if (/^[A-Z]/.test(n) || this.imports.has(n)) return { head: { type: 'name', name: n }, path };
      if (cls && /^[a-z]/.test(n)) return { head: { type: 'this' }, path: [n, ...path] };
      return { head: { type: 'local', name: n }, path };
    }
    return { head: { type: 'unknown' }, path };
  }

  private visit(node: SyntaxNode | null | undefined, fromId: string, scope: Scope, cls: ClassCtx | undefined): void {
    if (!node) return;
    switch (node.type) {
      case 'call_expression':
        this.call(node, fromId, scope, cls);
        return;
      case 'property_declaration': {
        const v = namedChildren(node).find((c) => c.type === 'variable_declaration');
        const n = v ? namedChildren(v).find((c) => c.type === 'simple_identifier')?.text : undefined;
        const declared = userTypeName(v ? namedChildren(v).find((c) => c.type === 'user_type' || c.type === 'nullable_type') : undefined);
        const value = namedChildren(node).find((c) => c !== v && c.type !== 'modifiers' && c.type !== 'binding_pattern_kind');
        if (n) scope.set(n, declared ?? this.constructedType(value));
        this.visit(value, fromId, scope, cls);
        return;
      }
      case 'for_statement': {
        const inner: Scope = new Map(scope);
        for (const v of namedChildren(node).filter((c) => c.type === 'variable_declaration')) {
          const n = namedChildren(v).find((c) => c.type === 'simple_identifier')?.text;
          if (n) inner.set(n, userTypeName(namedChildren(v).find((c) => c.type === 'user_type')));
        }
        for (const c of namedChildren(node)) if (c.type !== 'variable_declaration') this.visit(c, fromId, inner, cls);
        return;
      }
      case 'lambda_literal': {
        const inner: Scope = new Map(scope);
        inner.set('it', undefined);
        const params = namedChildren(node).find((c) => c.type === 'lambda_parameters');
        for (const p of params ? params.descendantsOfType('simple_identifier') : []) if (p) inner.set(p.text, undefined);
        for (const c of namedChildren(node)) if (c.type !== 'lambda_parameters') this.visit(c, fromId, inner, cls);
        return;
      }
      case 'callable_reference': {
        // ::handle, Foo::bar, this::handle
        const kids = namedChildren(node);
        const name = kids[kids.length - 1]?.text;
        const recv = kids.length >= 2 ? kids[0] : undefined;
        if (name && name !== 'class') {
          const recvName = recv ? userTypeName(recv) ?? recv.text : undefined;
          const ref: Ref = recvName ? { head: { type: 'name', name: recvName.split('.')[0] ?? recvName }, path: [...recvName.split('.').slice(1), name] } : cls?.members.has(name) ? { head: { type: 'this' }, path: [name] } : { head: { type: 'name', name }, path: [] };
          this.ctx.addRef(fromId, ref, 'callback', node);
        }
        return;
      }
      case 'string_literal': {
        const s = constString(node);
        if (s !== undefined) this.sql(s, fromId, node);
        for (const c of namedChildren(node)) if (c.type === 'interpolated_expression') this.visit(c, fromId, scope, cls);
        return;
      }
      case 'class_declaration':
      case 'object_declaration':
      case 'function_declaration':
        // Khai báo cục bộ: lời gọi bên trong thuộc về hàm chứa nó.
        for (const c of namedChildren(node)) if (c.type === 'class_body' || c.type === 'function_body') this.visit(c, fromId, new Map(scope), cls);
        return;
      case 'object_literal':
        for (const c of namedChildren(node)) if (c.type === 'class_body') this.visit(c, fromId, new Map(scope), cls);
        return;
      default:
        for (const c of namedChildren(node)) this.visit(c, fromId, scope, cls);
    }
  }

  private call(call: SyntaxNode, fromId: string, scope: Scope, cls: ClassCtx | undefined): void {
    const parts = callParts(call);
    if (!parts) return;
    const { fn, args, lambda } = parts;
    if (this.ktorRoute(fn, args, lambda, fromId, scope, cls)) return;
    let ref: Ref | undefined;
    let role: 'call' | 'new' = 'call';
    let at: SyntaxNode = fn;
    let method = '';
    if (fn.type === 'simple_identifier') {
      method = fn.text;
      if (scope.has(method)) ref = undefined;
      else if (/^[A-Z]/.test(method)) {
        ref = { head: { type: 'name', name: method }, path: [] };
        role = 'new';
      } else if (cls?.members.has(method)) ref = { head: { type: 'this' }, path: [method] };
      else ref = { head: { type: 'name', name: method }, path: [] };
      // Mount không khớp hàm nào (println, install...) bị bỏ ở bước ghép vì file đích không định nghĩa hàm đó.
      if (this.routing > 0 && ref?.head.type === 'name' && role === 'call') this.mount(method, call);
    } else if (fn.type === 'navigation_expression') {
      const kids = namedChildren(fn);
      const suffix = kids[kids.length - 1];
      const nameNode = suffix ? namedChildren(suffix).find((c) => c.type === 'simple_identifier') : undefined;
      method = nameNode?.text ?? '';
      if (nameNode) at = nameNode;
      const base = kids[0];
      if (base && (base.type === 'simple_identifier' || base.type === 'this_expression' || base.type === 'super_expression' || base.type === 'navigation_expression')) {
        const b = this.chain(fn, scope, cls);
        if (b) ref = b;
      } else {
        // Date().before(x): receiver là lời gọi constructor -> biết kiểu.
        const t = this.constructedType(base);
        if (method) ref = t ? { head: { type: 'typed', typeName: t }, path: [method] } : { head: { type: 'unknown' }, path: [method] };
        this.visit(base, fromId, scope, cls);
      }
    } else this.visit(fn, fromId, scope, cls);
    if (ref && ref.head.type !== 'local') this.ctx.addRef(fromId, ref, role, at);
    if (ref) this.dbCall(ref, method, fromId, call);
    if (method) this.outbound(call, fn, method, args, ref, fromId);
    for (const a of args) {
      const e = argExpr(a);
      if (e?.type === 'simple_identifier' && !scope.has(e.text) && !cls?.fields.has(e.text) && /^[a-z]/.test(e.text) && cls?.members.has(e.text)) {
        this.ctx.addRef(fromId, { head: { type: 'this' }, path: [e.text] }, 'callback', e);
      } else this.visit(a, fromId, scope, cls);
    }
    if (lambda) this.visit(lambda, fromId, scope, cls);
  }

  /** Ktor: `route("/x") { }`, `get("/x") { }`, `routing { }`. */
  private ktorRoute(fn: SyntaxNode, args: SyntaxNode[], lambda: SyntaxNode | undefined, fromId: string, scope: Scope, cls: ClassCtx | undefined): boolean {
    if (!this.ktor || !lambda || fn.type !== 'simple_identifier') return false;
    const name = fn.text;
    const path = constString(argExpr(args[0]));
    if (name === 'routing' || name === 'authenticate' || name === 'rateLimit') {
      this.routing++;
      this.visit(lambda, fromId, scope, cls);
      this.routing--;
      return true;
    }
    if (name === 'route' && path !== undefined && this.routing > 0) {
      this.prefixes.push(path);
      this.visit(lambda, fromId, scope, cls);
      this.prefixes.pop();
      return true;
    }
    if (KTOR_VERBS.has(name) && this.routing > 0 && (args.length === 0 || path !== undefined) && !this.ctx.isTest) {
      const qualifiedName = `${name.toUpperCase()} ${joinRoutePath(...this.prefixes, path ?? '')}`;
      const routeId = this.ctx.addSymbol({ kind: 'route', name: qualifiedName, qualifiedName, from: fn, parentId: this.fn?.id ?? fromId });
      this.visit(lambda, routeId, new Map(scope), cls);
      return true;
    }
    return false;
  }

  /** Trong khối routing: `orders()` gắn các route của `fun Route.orders()` vào tiền tố hiện tại. */
  private mount(fnName: string, call: SyntaxNode): void {
    const line = startLineOf(call);
    const within = this.fn ? { within: this.fn.qn } : {};
    const prefix = joinRoutePath(...this.prefixes);
    if (this.imports.has(fnName)) this.ctx.facts.mounts.push({ prefix, local: fnName, fn: fnName, line, ...within });
    else this.ctx.facts.mounts.push({ prefix, samePackage: true, fn: fnName, line, ...within });
  }

  /** Repository Spring Data / DAO Room; bảng Exposed (`Users.select {}`). */
  private dbCall(ref: Ref, method: string, fromId: string, at: SyntaxNode): void {
    if (ref.head.type === 'typed' && ref.path.length === 1 && /(Repository|Repo|Dao|DAO)$/.test(ref.head.typeName)) {
      const access = REPO_WRITE.test(method) ? 'writes' : REPO_READ.test(method) ? 'reads' : undefined;
      if (access) this.ctx.addDb(fromId, access, { type: 'model', ref: { head: ref.head, path: [] } }, at);
    } else if (ref.head.type === 'name' && ref.path.length === 1 && /^[A-Z]/.test(ref.head.name)) {
      const access = EXPOSED_WRITE.has(method) ? 'writes' : EXPOSED_READ.has(method) ? 'reads' : undefined;
      if (access) this.ctx.addDb(fromId, access, { type: 'model', ref: { head: ref.head, path: [] } }, at);
    }
  }

  private outbound(call: SyntaxNode, fn: SyntaxNode, name: string, args: SyntaxNode[], ref: Ref | undefined, fromId: string): void {
    const recvType = ref?.head.type === 'typed' ? ref.head.typeName : '';
    const recv = fn.type === 'navigation_expression' ? namedChildren(fn)[0] : undefined;
    const recvName = recv?.text.split('.').pop() ?? '';
    const push = (fact: Omit<OutboundFact, 'from' | 'line'>) => this.ctx.facts.outbound.push({ from: fromId, line: startLineOf(call), ...fact });
    const url = (i: number) => {
      const s = rawString(argExpr(args[i]));
      return s !== undefined ? templatePath(s, URL_INTERP) : undefined;
    };
    const is = (type: string, re: RegExp) => recvType === type || re.test(recvName);
    if (is('RestTemplate', /restTemplate$/i) || is('TestRestTemplate', /restTemplate$/i)) {
      const method = REST_TEMPLATE[name];
      const u = url(0);
      if (method && u) push({ http: { method, ...u } });
      return;
    }
    // WebClient: webClient.get().uri("/x")
    if (name === 'uri' && recv?.type === 'call_expression') {
      const inner = callParts(recv);
      const verb = inner?.fn.type === 'navigation_expression' ? namedChildren(namedChildren(inner.fn).pop() ?? inner.fn).find((c) => c.type === 'simple_identifier')?.text : undefined;
      const u = url(0);
      if (verb && KTOR_VERBS.has(verb) && u) push({ http: { method: verb.toUpperCase(), ...u } });
      return;
    }
    // Ktor client / MockMvc DSL: client.get("/x"), mockMvc.post("/x")
    if (KTOR_VERBS.has(name) && (is('HttpClient', /client$/i) || is('MockMvc', /mockMvc$/i))) {
      const u = url(0);
      if (u) push({ http: { method: name.toUpperCase(), ...u } });
      return;
    }
    const channel = (i: number) => constString(argExpr(args[i]));
    if ((is('KafkaTemplate', /kafkaTemplate$/i) && name === 'send') || (name === 'send' && /^kafka/i.test(recvName))) {
      const t = channel(0);
      if (t) push({ message: { channel: t, kinds: ['KAFKA'] } });
    } else if (is('RabbitTemplate', /rabbitTemplate$|amqpTemplate$/i) && name === 'convertAndSend') {
      const q = args.length >= 3 ? channel(1) : channel(0);
      if (q) push({ message: { channel: q, kinds: ['QUEUE'] } });
    }
  }
}

export const kotlinAdapter: LanguageAdapter = {
  id: 'kotlin',
  extensions: ['.kt', '.kts'],
  grammarFor: () => 'tree-sitter-kotlin.wasm',
  extract(root, ctx) {
    new KotlinWalker(ctx, root).run();
  },
};
