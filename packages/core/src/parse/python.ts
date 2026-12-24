import { namedChildren, stringLiteralValue, type ExtractContext, type LanguageAdapter } from './adapter.js';
import { cleanPyDocstring } from './text.js';
import type { SyntaxNode } from './treeSitter.js';

/**
 * Adapter cho Python.
 *
 * - def cấp module: function; def trong class: method; class lồng class: class.
 * - Hàm có decorator: vùng tính cả decorator.
 * - Route Flask/FastAPI (`@app.route`, `@bp.get`, `@router.post`, `@router.api_route`): mỗi HTTP method một node
 *   route (vùng là dòng decorator), nối tới hàm xử lý bằng cạnh `handles`.
 * - Hàm lồng trong hàm khác không tạo node riêng, TRỪ hàm xử lý route khai báo trong app factory
 *   (`def create_app(): @app.route(...) def x()`), vì đó là điểm vào của API.
 */

const ROUTE_DECORATOR_METHODS = new Set(['route', 'api_route', 'get', 'post', 'put', 'patch', 'delete', 'head', 'options']);
const ROUTER_FACTORY = /^(?:[\w.]+\.)?(Flask|Blueprint|FastAPI|APIRouter|Sanic|Quart)$/;
const ROUTER_NAME = /^(app|api|bp|router|blueprint)$|_(bp|blueprint|router|api|app)$/;

interface Scope {
  parentId: string;
  prefix: string;
  inClass: boolean;
}

interface RouterInfo {
  prefix: string;
}

interface FileFacts {
  routers: Map<string, RouterInfo>;
  otherVars: Set<string>;
}

function join(prefix: string, name: string): string {
  return prefix ? `${prefix}.${name}` : name;
}

function keywordArg(args: SyntaxNode | null, key: string): SyntaxNode | undefined {
  if (!args) return undefined;
  for (const a of namedChildren(args)) {
    if (a.type === 'keyword_argument' && a.childForFieldName('name')?.text === key) {
      return a.childForFieldName('value') ?? undefined;
    }
  }
  return undefined;
}

function collectFacts(root: SyntaxNode): FileFacts {
  const routers = new Map<string, RouterInfo>();
  const otherVars = new Set<string>();
  for (const stmt of namedChildren(root)) {
    if (stmt.type !== 'expression_statement') continue;
    const asg = stmt.namedChild(0);
    if (!asg || asg.type !== 'assignment') continue;
    const left = asg.childForFieldName('left');
    const right = asg.childForFieldName('right');
    if (!left || left.type !== 'identifier' || !right) continue;
    if (right.type === 'call' && ROUTER_FACTORY.test(right.childForFieldName('function')?.text ?? '')) {
      const args = right.childForFieldName('arguments');
      const prefixNode = keywordArg(args, 'prefix') ?? keywordArg(args, 'url_prefix');
      routers.set(left.text, { prefix: stringLiteralValue(prefixNode) ?? '' });
    } else {
      otherVars.add(left.text);
    }
  }
  return { routers, otherVars };
}

/** Docstring: câu lệnh đầu tiên của thân hàm/class là một chuỗi. */
function docstringOf(def: SyntaxNode): string | undefined {
  const body = def.childForFieldName('body');
  const first = body ? namedChildren(body).find((c) => c.type !== 'comment') : undefined;
  if (!first || first.type !== 'expression_statement') return undefined;
  const str = first.namedChild(0);
  if (!str || str.type !== 'string') return undefined;
  return cleanPyDocstring(str.text);
}

class PyWalker {
  private readonly facts: FileFacts;

  constructor(
    private readonly ctx: ExtractContext,
    root: SyntaxNode,
  ) {
    this.facts = collectFacts(root);
  }

  block(parent: SyntaxNode, scope: Scope): void {
    for (const stmt of namedChildren(parent)) this.statement(stmt, scope);
  }

  private statement(stmt: SyntaxNode, scope: Scope): void {
    switch (stmt.type) {
      case 'function_definition':
        this.addFunction(stmt, stmt, [], scope);
        return;
      case 'class_definition':
        this.addClass(stmt, stmt, scope);
        return;
      case 'decorated_definition': {
        const def = stmt.childForFieldName('definition');
        if (!def) return;
        const decorators = namedChildren(stmt).filter((c) => c.type === 'decorator');
        if (def.type === 'function_definition') this.addFunction(stmt, def, decorators, scope);
        else if (def.type === 'class_definition') this.addClass(stmt, def, scope);
        return;
      }
      case 'expression_statement': {
        // f = lambda x: ...
        const asg = stmt.namedChild(0);
        if (asg?.type !== 'assignment') return;
        const left = asg.childForFieldName('left');
        const right = asg.childForFieldName('right');
        if (left?.type === 'identifier' && right?.type === 'lambda') {
          this.ctx.addSymbol({
            kind: scope.inClass ? 'method' : 'function',
            name: left.text,
            qualifiedName: join(scope.prefix, left.text),
            from: stmt,
            parentId: scope.parentId,
          });
        }
        return;
      }
      case 'if_statement':
      case 'try_statement':
      case 'with_statement': {
        // if __name__ == "__main__": / try: import ... — vẫn tìm def bên trong.
        if (scope.inClass || scope.parentId !== this.ctx.fileNodeId) return;
        for (const child of namedChildren(stmt)) {
          if (child.type === 'block') this.block(child, scope);
          else if (['else_clause', 'elif_clause', 'except_clause', 'finally_clause'].includes(child.type)) {
            for (const b of namedChildren(child)) if (b.type === 'block') this.block(b, scope);
          }
        }
        return;
      }
      default:
        return;
    }
  }

  private addClass(outer: SyntaxNode, def: SyntaxNode, scope: Scope): void {
    const name = def.childForFieldName('name')?.text;
    if (!name) return;
    const qualifiedName = join(scope.prefix, name);
    const id = this.ctx.addSymbol({
      kind: 'class',
      name,
      qualifiedName,
      from: outer,
      parentId: scope.parentId,
      doc: docstringOf(def),
    });
    const body = def.childForFieldName('body');
    if (body) this.block(body, { parentId: id, prefix: qualifiedName, inClass: true });
  }

  private addFunction(outer: SyntaxNode, def: SyntaxNode, decorators: SyntaxNode[], scope: Scope): string | undefined {
    const name = def.childForFieldName('name')?.text;
    if (!name) return undefined;
    const routes = this.ctx.isTest ? [] : decorators.flatMap((d) => this.routesOf(d));
    const routeIds = routes.map(({ verb, path, decorator }) =>
      this.ctx.addSymbol({
        kind: 'route',
        name: `${verb} ${path}`,
        qualifiedName: `${verb} ${path}`,
        from: decorator,
        parentId: scope.parentId,
      }),
    );
    const id = this.ctx.addSymbol({
      kind: scope.inClass ? 'method' : 'function',
      name,
      qualifiedName: join(scope.prefix, name),
      from: outer,
      parentId: scope.parentId,
      doc: docstringOf(def),
    });
    routeIds.forEach((routeId, i) => {
      const decorator = routes[i]?.decorator;
      if (decorator) this.ctx.addEdge(routeId, id, 'handles', decorator);
    });
    const body = def.childForFieldName('body');
    if (body) this.nestedRouteHandlers(body, id);
    return id;
  }

  /** Hàm xử lý route khai báo bên trong hàm khác (app factory). Các hàm lồng khác bị bỏ qua. */
  private nestedRouteHandlers(body: SyntaxNode, parentId: string): void {
    if (this.ctx.isTest) return;
    for (const dec of body.descendantsOfType('decorated_definition')) {
      if (!dec) continue;
      const def = dec.childForFieldName('definition');
      if (def?.type !== 'function_definition') continue;
      const decorators = namedChildren(dec).filter((c) => c.type === 'decorator');
      if (!decorators.some((d) => this.routesOf(d).length > 0)) continue;
      // Chỉ lấy hàm nằm trực tiếp trong hàm cha; hàm lồng sâu hơn do lần gọi đệ quy xử lý.
      let between = dec.parent;
      let nested = false;
      while (between && between.id !== body.id) {
        if (between.type === 'function_definition' || between.type === 'class_definition') nested = true;
        between = between.parent;
      }
      if (nested) continue;
      this.addFunction(dec, def, decorators, { parentId, prefix: '', inClass: false });
    }
  }

  private routesOf(decorator: SyntaxNode): { verb: string; path: string; decorator: SyntaxNode }[] {
    const call = decorator.namedChild(0);
    if (!call || call.type !== 'call') return [];
    const fn = call.childForFieldName('function');
    if (!fn || fn.type !== 'attribute') return [];
    const receiver = fn.childForFieldName('object');
    const method = fn.childForFieldName('attribute')?.text;
    if (!receiver || receiver.type !== 'identifier' || !method || !ROUTE_DECORATOR_METHODS.has(method)) return [];
    const info = this.facts.routers.get(receiver.text);
    if (!info && (this.facts.otherVars.has(receiver.text) || !ROUTER_NAME.test(receiver.text))) return [];
    const args = call.childForFieldName('arguments');
    const firstPositional = args ? namedChildren(args).find((a) => a.type !== 'keyword_argument' && a.type !== 'comment') : undefined;
    const path = stringLiteralValue(firstPositional ?? keywordArg(args, 'path') ?? keywordArg(args, 'rule'));
    if (path === undefined || !path.startsWith('/')) return [];
    const fullPath = (info?.prefix ?? '') + path;
    let verbs: string[];
    if (method === 'route' || method === 'api_route') {
      const methodsNode = keywordArg(args, 'methods');
      verbs = methodsNode
        ? namedChildren(methodsNode).map((m) => stringLiteralValue(m)?.toUpperCase()).filter((m): m is string => !!m)
        : ['GET'];
      if (verbs.length === 0) verbs = ['GET'];
    } else {
      verbs = [method.toUpperCase()];
    }
    return verbs.map((verb) => ({ verb, path: fullPath, decorator }));
  }
}

export const pythonAdapter: LanguageAdapter = {
  id: 'python',
  extensions: ['.py', '.pyi'],
  grammarFor: () => 'tree-sitter-python.wasm',
  extract(root, ctx) {
    new PyWalker(ctx, root).block(root, { parentId: ctx.fileNodeId, prefix: '', inClass: false });
  },
};
