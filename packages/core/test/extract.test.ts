import { describe, expect, it } from 'vitest';
import { symbols } from './helpers.js';

describe('TS/JS: các dạng khai báo hàm', () => {
  it('const f = () => {}, function expression, exports.f, module.exports.f', async () => {
    const { symbols: s } = await symbols('a.js', [
      'const f = () => {};',
      'let g = function () {};',
      'exports.h = function () {};',
      'module.exports.k = async () => {};',
      'Foo.prototype.bar = function () {};',
    ].join('\n'));
    expect(s.map((x) => `${x.kind} ${x.qn} ${x.lines.join('-')}`)).toEqual([
      'function f 1-1',
      'function g 2-2',
      'function h 3-3',
      'function k 4-4',
      'method Foo.bar 5-5',
    ]);
  });

  it('module.exports = { ... } và export default', async () => {
    const { symbols: s } = await symbols('b.js', [
      'module.exports = {',
      '  list() {},',
      '  create: async () => {},',
      '  name: "x",',
      '};',
    ].join('\n'));
    expect(s.map((x) => `${x.kind} ${x.qn}`)).toEqual(['function list', 'function create']);

    const d = await symbols('c.ts', 'export default () => 1;\nexport default class {}');
    expect(d.symbols.map((x) => `${x.kind} ${x.qn}`)).toEqual(['function default', 'class default']);
  });

  it('method trong object, kể cả object lồng', async () => {
    const { symbols: s } = await symbols('d.ts', [
      'export const api = {',
      '  users: {',
      '    list() {},',
      '  },',
      '  ping: () => 1,',
      '  version: 2,',
      '};',
    ].join('\n'));
    expect(s.map((x) => `${x.kind} ${x.qn} ${x.lines.join('-')}`)).toEqual([
      'method api.users.list 3-3',
      'method api.ping 5-5',
    ]);
  });

  it('hàm bọc: memo, forwardRef lồng, useCallback; không coi arr.map là hàm', async () => {
    const { symbols: s } = await symbols('e.tsx', [
      'export const A = memo(() => <div />);',
      'export const B = memo(forwardRef((props, ref) => <div ref={ref} />));',
      'const handler = asyncHandler(async (req, res) => {});',
      'const doubled = [1, 2].map((x) => x * 2);',
      'const timer = setTimeout(() => {}, 10);',
    ].join('\n'));
    expect(s.map((x) => x.qn)).toEqual(['A', 'B', 'handler']);
  });

  it('class: method, constructor, getter, field arrow, decorator tính vào vùng', async () => {
    const { symbols: s } = await symbols('f.ts', [
      'class K {',
      '  @Get()',
      '  list() {}',
      '  value = 1;',
      '  handle = () => {};',
      '}',
    ].join('\n'));
    expect(s.map((x) => `${x.kind} ${x.qn} ${x.lines.join('-')}`)).toEqual([
      'class K 1-6',
      'method K.list 2-3',
      'method K.handle 5-5',
    ]);
  });

  it('hàm lồng trong hàm không tạo node riêng', async () => {
    const { symbols: s } = await symbols('g.ts', [
      'export function outer() {',
      '  function inner() {}',
      '  const arrow = () => {};',
      '  class Local {}',
      '  return inner;',
      '}',
    ].join('\n'));
    expect(s.map((x) => `${x.qn} ${x.lines.join('-')}`)).toEqual(['outer 1-6']);
  });
});

describe('TS/JS: route', () => {
  it('route Express có handler inline là một node, code bên trong thuộc route', async () => {
    const { symbols: s } = await symbols('routes.ts', [
      "const router = express.Router();",
      "router.post('/x', auth, async (req, res) => {",
      '  function helper() {}',
      '  const inner = () => helper();',
      '  res.json(inner());',
      '});',
    ].join('\n'));
    expect(s).toEqual([{ kind: 'route', qn: 'POST /x', lines: [2, 6] }]);
  });

  it('axios.get, fetch client, supertest không phải route', async () => {
    const { symbols: s } = await symbols('client.ts', [
      "const api = axios.create();",
      "export async function load() {",
      "  await axios.get('/x');",
      "  await axios.post('/x', { a: 1 });",
      "  await api.get('/y', { params: {} });",
      "  await request(app).get('/z').expect(200);",
      "}",
    ].join('\n'));
    expect(s.map((x) => x.kind)).toEqual(['function']);
  });

  it('file test không sinh route, kể cả khi gọi app.get', async () => {
    const { symbols: s } = await symbols('src/__tests__/server.test.ts', [
      "app.get('/fake', (req, res) => res.end());",
      "function helper() {}",
    ].join('\n'));
    expect(s.map((x) => `${x.kind} ${x.qn}`)).toEqual(['function helper']);
  });

  it('route đăng ký bên trong hàm thuộc hàm đó; app.use không phải route', async () => {
    const result = await symbols('server.js', [
      'function registerRoutes(app) {',
      "  app.use('/api', apiRouter);",
      "  app.get('/health', (req, res) => res.end());",
      '}',
    ].join('\n'));
    expect(result.symbols.map((x) => `${x.kind} ${x.qn} ${x.lines.join('-')}`)).toEqual([
      'function registerRoutes 1-4',
      'route GET /health 3-3',
    ]);
    const route = result.nodes.find((n) => n.kind === 'route');
    expect(route?.parentId).toBe('function:server.js#registerRoutes');
  });
});

describe('Python: route và hàm', () => {
  it('route Flask/FastAPI dùng decorator: route và hàm xử lý là hai node nối bằng handles', async () => {
    const result = await symbols('api.py', [
      'from fastapi import FastAPI',
      'app = FastAPI()',
      '',
      '@app.get("/items/{id}")',
      'async def read_item(id: int):',
      '    return id',
    ].join('\n'));
    expect(result.symbols.map((x) => `${x.kind} ${x.qn} ${x.lines.join('-')}`)).toEqual([
      'route GET /items/{id} 4-4',
      'function read_item 4-6',
    ]);
    expect(result.edges).toEqual([
      {
        from: 'route:api.py#GET /items/{id}',
        to: 'function:api.py#read_item',
        kind: 'handles',
        confidence: 'certain',
        evidence: { file: 'api.py', line: 4 },
      },
    ]);
  });

  it('requests.get và decorator thường không phải route; file test không sinh route', async () => {
    const a = await symbols('client.py', [
      'import requests',
      '@lru_cache()',
      'def get():',
      '    return requests.get("/x")',
    ].join('\n'));
    expect(a.symbols.map((x) => x.kind)).toEqual(['function']);

    const b = await symbols('tests/test_api.py', [
      'app = Flask(__name__)',
      '@app.route("/fake")',
      'def fake():',
      '    pass',
    ].join('\n'));
    expect(b.symbols.map((x) => x.kind)).toEqual(['function']);
  });

  it('hàm lồng không tạo node, trừ hàm route trong app factory', async () => {
    const { symbols: s } = await symbols('factory.py', [
      'def create_app():',
      '    app = Flask(__name__)',
      '    def helper():',
      '        pass',
      '    @app.route("/ping")',
      '    def ping():',
      '        def deep():',
      '            pass',
      '        return "ok"',
      '    return app',
    ].join('\n'));
    expect(s.map((x) => `${x.kind} ${x.qn} ${x.lines.join('-')}`)).toEqual([
      'function create_app 1-10',
      'route GET /ping 5-5',
      'function ping 5-9',
    ]);
  });
});

describe('vị trí dòng với tiếng Việt, emoji, BOM, CRLF', () => {
  const ts = [
    '// Chú thích có dấu và emoji 🎉👨‍👩‍👧',
    'const s = "Đơn hàng 🛒";',
    '/** Tính tiền 💰 */',
    'export function tinhTien() {',
    '  return "₫";',
    '}',
    'export const x = () => 1;',
  ];
  for (const [label, prefix, eol] of [
    ['LF', '', '\n'],
    ['CRLF', '', '\r\n'],
    ['BOM + LF', '\uFEFF', '\n'],
    ['BOM + CRLF', '\uFEFF', '\r\n'],
  ] as const) {
    it(`TypeScript ${label}`, async () => {
      const { symbols: s } = await symbols('vi.ts', prefix + ts.join(eol));
      expect(s).toEqual([
        { kind: 'function', qn: 'tinhTien', lines: [4, 6], doc: 'Tính tiền 💰' },
        { kind: 'function', qn: 'x', lines: [7, 7] },
      ]);
    });

    it(`Python ${label}`, async () => {
      const py = ['# Tiếng Việt 🇻🇳', 'S = "🛒"', '', 'def tinh_tien():', '    """Tính tiền 💰', '', '    Chi tiết."""', '    return 1'];
      const { symbols: s } = await symbols('vi.py', prefix + py.join(eol));
      expect(s).toEqual([{ kind: 'function', qn: 'tinh_tien', lines: [4, 8], doc: 'Tính tiền 💰\n\nChi tiết.' }]);
    });
  }
});

describe('file sai cú pháp', () => {
  it('trả về problem thay vì ném lỗi, vẫn lấy phần đọc được', async () => {
    const result = await symbols('bad.ts', 'export function ok() { return 1; }\nfunction (((( {');
    expect(result.problem?.kind).toBe('syntax');
    expect(result.symbols.some((x) => x.qn === 'ok')).toBe(true);
  });

  it('file nhị phân giả dạng .py vẫn không làm hỏng', async () => {
    const result = await symbols('weird.py', '\u0001\u0002 def ((( :::');
    expect(result.nodes[0]?.kind).toBe('file');
  });
});
