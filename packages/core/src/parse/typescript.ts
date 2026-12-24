import {
  namedChildren,
  stringLiteralValue,
  type ExtractContext,
  type LanguageAdapter,
} from './adapter.js';
import { cleanJsComment } from './text.js';
import type { SyntaxNode } from './treeSitter.js';

/**
 * Adapter cho TS/TSX/JS/JSX.
 *
 * Quy tắc chính:
 * - Hàm lồng trong hàm khác không tạo node riêng (thuộc hàm cha).
 * - `const f = () => {}`, `const f = memo(() => {})`, `exports.f = ...`, `module.exports = {...}`.
 * - Method trong class và trong object literal cấp cao nhất.
 * - Route Express-style: `router.post('/x', ...handlers)` là MỘT node route, code handler inline thuộc route.
 */

const FUNCTION_VALUE = new Set(['arrow_function', 'function_expression', 'function', 'generator_function']);
const WRAPPER_DENYLIST = new Set([
  'map', 'filter', 'reduce', 'reduceRight', 'forEach', 'find', 'findIndex', 'some', 'every',
  'flatMap', 'sort', 'then', 'catch', 'finally', 'setTimeout', 'setInterval', 'describe', 'it', 'test',
]);
const ROUTE_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'del', 'options', 'head', 'all']);
const ROUTER_FACTORY_CALL = /^(express|express\.Router|Router|fastify|Fastify|polka|createRouter)$/;
const ROUTER_FACTORY_NEW = /^(Router|KoaRouter|Hono|Elysia)$/;
const ROUTER_NAME = /^(app|router|routes)$|(Router|Routes|router)$/;
const MAX_OBJECT_DEPTH = 3;

interface Scope {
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
  while (cur && ['parenthesized_expression', 'as_expression', 'satisfies_expression', 'non_null_expression', 'type_assertion'].includes(cur.type)) {
    cur = cur.namedChild(0);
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

function collectFacts(root: SyntaxNode): FileFacts {
  const routerVars = new Set<string>();
  const otherVars = new Set<string>();
  for (const decl of root.descendantsOfType('variable_declarator')) {
    if (!decl) continue;
    const name = decl.childForFieldName('name');
    if (!name || name.type !== 'identifier') continue;
    const value = unwrap(decl.childForFieldName('value'));
    if (!value) continue;
    if (value.type === 'call_expression' && ROUTER_FACTORY_CALL.test(value.childForFieldName('function')?.text ?? '')) {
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

/** Nhận diện `X.method('/path', ...handlers)`. Trả về [METHOD, path] nếu là route. */
function routeOf(call: SyntaxNode, facts: FileFacts): [string, string] | undefined {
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
  return [verb, path];
}

class TsWalker {
  private readonly facts: FileFacts;

  constructor(
    private readonly ctx: ExtractContext,
    root: SyntaxNode,
  ) {
    this.facts = collectFacts(root);
  }

  statements(parent: SyntaxNode, scope: Scope): void {
    for (const stmt of namedChildren(parent)) this.statement(stmt, scope, stmt);
  }

  /** anchor: node để lấy doc và dòng bắt đầu (ví dụ export_statement bao ngoài). */
  private statement(stmt: SyntaxNode, scope: Scope, anchor: SyntaxNode): void {
    switch (stmt.type) {
      case 'export_statement': {
        const decl = stmt.childForFieldName('declaration');
        if (decl) {
          this.statement(decl, scope, stmt);
          return;
        }
        const value = stmt.childForFieldName('value');
        if (value) this.defaultExport(value, scope, stmt);
        return;
      }
      case 'function_declaration':
      case 'generator_function_declaration': {
        const name = stmt.childForFieldName('name')?.text ?? 'default';
        this.addFunction('function', name, scope, anchor, stmt, stmt.childForFieldName('body'));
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
        this.scanRoutes(stmt, scope.parentId, anchor);
        return;
      }
      case 'comment':
      case 'import_statement':
      case 'interface_declaration':
      case 'type_alias_declaration':
      case 'enum_declaration':
      case 'function_signature':
      case 'ambient_declaration':
        return;
      default:
        // if/try/block cấp cao nhất: chỉ tìm route, không tạo hàm.
        this.scanRoutes(stmt, scope.parentId, undefined);
    }
  }

  private defaultExport(value: SyntaxNode, scope: Scope, anchor: SyntaxNode): void {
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
      this.addFunction('function', name, scope, anchor, anchor, fn.childForFieldName('body'));
    }
  }

  private declarator(d: SyntaxNode, scope: Scope, span: SyntaxNode): void {
    const nameNode = d.childForFieldName('name');
    if (!nameNode || nameNode.type !== 'identifier') return;
    const name = nameNode.text;
    const value = unwrap(d.childForFieldName('value'));
    if (!value) return;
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
      this.addFunction('function', name, scope, span, span, fn.childForFieldName('body'));
      return;
    }
    this.scanRoutes(value, scope.parentId, undefined);
  }

  private assignment(expr: SyntaxNode, scope: Scope, anchor: SyntaxNode): void {
    const left = expr.childForFieldName('left');
    const right = unwrap(expr.childForFieldName('right'));
    if (!left || !right) return;
    const target = left.text.replace(/\s+/g, '');

    // module.exports = { a() {}, b: () => {} } | module.exports = function name() {}
    if (target === 'module.exports' || target === 'exports') {
      if (right.type === 'object') {
        this.objectMembers(right, scope, '', 'function', 0);
        return;
      }
      const fn = functionValue(right);
      if (fn) {
        const name = fn.childForFieldName('name')?.text ?? 'default';
        this.addFunction('function', name, scope, anchor, anchor, fn.childForFieldName('body'));
      }
      return;
    }

    if (left.type === 'member_expression') {
      const obj = left.childForFieldName('object')?.text.replace(/\s+/g, '') ?? '';
      const prop = memberName(left.childForFieldName('property'));
      const fn = functionValue(right);
      if (prop && fn) {
        // exports.f = ... | module.exports.f = ...
        if (obj === 'exports' || obj === 'module.exports') {
          this.addFunction('function', prop, scope, anchor, anchor, fn.childForFieldName('body'));
          return;
        }
        // Foo.prototype.bar = function () {}
        const proto = /^([A-Za-z_$][\w$]*)\.prototype$/.exec(obj);
        if (proto?.[1]) {
          this.addFunction('method', prop, { ...scope, prefix: join(scope.prefix, proto[1]) }, anchor, anchor, fn.childForFieldName('body'));
          return;
        }
      }
    }
    this.scanRoutes(expr, scope.parentId, undefined);
  }

  private objectMembers(obj: SyntaxNode, scope: Scope, prefix: string, kind: 'method' | 'function', depth: number): void {
    const fullPrefix = prefix ? join(scope.prefix, prefix) : scope.prefix;
    for (const member of namedChildren(obj)) {
      if (member.type === 'method_definition') {
        const name = memberName(member.childForFieldName('name'));
        if (name) this.addFunction(kind, name, { ...scope, prefix: fullPrefix }, member, member, member.childForFieldName('body'));
      } else if (member.type === 'pair') {
        const name = memberName(member.childForFieldName('key'));
        const value = unwrap(member.childForFieldName('value'));
        if (!name || !value) continue;
        const fn = functionValue(value);
        if (fn) {
          this.addFunction(kind, name, { ...scope, prefix: fullPrefix }, member, member, fn.childForFieldName('body'));
        } else if (value.type === 'object' && depth + 1 < MAX_OBJECT_DEPTH) {
          this.objectMembers(value, { ...scope, prefix: fullPrefix }, name, kind, depth + 1);
        }
      }
    }
  }

  private addClass(name: string, scope: Scope, anchor: SyntaxNode, cls: SyntaxNode): void {
    const qualifiedName = join(scope.prefix, name);
    const id = this.ctx.addSymbol({
      kind: 'class',
      name,
      qualifiedName,
      from: anchor,
      parentId: scope.parentId,
      doc: docFor(anchor),
    });
    const body = cls.childForFieldName('body');
    if (!body) return;
    const inner: Scope = { parentId: id, prefix: qualifiedName };
    let pendingDecorator: SyntaxNode | undefined;
    for (const member of namedChildren(body)) {
      if (member.type === 'decorator') {
        pendingDecorator ??= member;
        continue;
      }
      const from = pendingDecorator ?? member;
      pendingDecorator = undefined;
      if (member.type === 'method_definition') {
        const memberNameText = memberName(member.childForFieldName('name'));
        if (memberNameText) this.addFunction('method', memberNameText, inner, from, member, member.childForFieldName('body'));
      } else if (member.type === 'public_field_definition' || member.type === 'field_definition') {
        const key = member.childForFieldName('name') ?? member.childForFieldName('property');
        const memberNameText = memberName(key);
        const fn = functionValue(member.childForFieldName('value'));
        if (memberNameText && fn) this.addFunction('method', memberNameText, inner, from, member, fn.childForFieldName('body'));
      }
    }
  }

  private addFunction(
    kind: 'function' | 'method',
    name: string,
    scope: Scope,
    anchor: SyntaxNode,
    end: SyntaxNode,
    body: SyntaxNode | null,
  ): void {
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
    // Không tạo node cho hàm lồng; chỉ tìm route đăng ký bên trong (ví dụ registerRoutes(app)).
    if (body) this.scanRoutes(body, id, undefined);
  }

  /** Tìm lời gọi đăng ký route trong cây con. Không đi vào bên trong route đã nhận. */
  private scanRoutes(node: SyntaxNode, parentId: string, statementAnchor: SyntaxNode | undefined): void {
    if (this.ctx.isTest) return;
    const stack: SyntaxNode[] = [node];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (!cur) continue;
      if (cur.type === 'call_expression') {
        const route = routeOf(cur, this.facts);
        if (route) {
          const [verb, path] = route;
          const qualifiedName = `${verb} ${path}`;
          // Câu lệnh chỉ gồm lời gọi route: vùng và doc theo câu lệnh.
          const whole = statementAnchor && unwrap(statementAnchor.namedChild(0))?.id === cur.id ? statementAnchor : cur;
          this.ctx.addSymbol({
            kind: 'route',
            name: qualifiedName,
            qualifiedName,
            from: whole,
            parentId,
            doc: whole === statementAnchor ? docFor(whole) : undefined,
          });
          continue;
        }
      }
      const children = namedChildren(cur);
      for (let i = children.length - 1; i >= 0; i--) {
        const child = children[i];
        if (child) stack.push(child);
      }
    }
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
  extract(root, ctx) {
    new TsWalker(ctx, root).statements(root, { parentId: ctx.fileNodeId, prefix: '' });
  },
};
