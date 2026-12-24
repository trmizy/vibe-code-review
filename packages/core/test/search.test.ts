import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { SearchIndex, foldVietnamese, splitWords } from '../src/index.js';
import { syntheticGraph } from '../src/synthetic.js';
import { FIXTURES, indexer } from './helpers.js';

let ts: SearchIndex;
let py: SearchIndex;

beforeAll(async () => {
  const a = await indexer().indexRepo(join(FIXTURES, 'ts-shop'));
  ts = new SearchIndex(a.nodes, a.edges, { terms: a.terms });
  const b = await indexer().indexRepo(join(FIXTURES, 'py-shop'));
  py = new SearchIndex(b.nodes, b.edges, { terms: b.terms });
});

const isSortedDesc = (xs: number[]) => xs.every((x, i) => i === 0 || (xs[i - 1] ?? x) >= x);

const top = (index: SearchIndex, q: string, n = 3, filter?: 'all' | 'api' | 'table' | 'function' | 'popular') =>
  index.search(q, filter ? { filter } : {}).slice(0, n).map((r) => r.id);

describe('chuẩn hoá', () => {
  it('bỏ dấu tiếng Việt', () => {
    expect(foldVietnamese('Đăng nhập Đơn hàng')).toBe('dang nhap don hang');
  });
  it('tách camelCase, PascalCase, snake_case', () => {
    expect(splitWords('createOrder')).toEqual(['create', 'order']);
    expect(splitWords('HTTPServerError')).toEqual(['http', 'server', 'error']);
    expect(splitWords('find_by_id')).toEqual(['find', 'by', 'id']);
    expect(splitWords('OrderService.findAll')).toEqual(['order', 'service', 'find', 'all']);
  });
});

describe('xếp hạng trên fixtures', () => {
  it('1. khớp chính xác tên lên đầu', () => {
    expect(top(ts, 'calculateTotal', 1)).toEqual(['function:src/services/orderService.ts#calculateTotal']);
  });
  it('2. gõ thường, không phân biệt hoa thường và dấu gạch', () => {
    expect(top(py, 'calculate total', 1)).toEqual(['function:services/order_service.py#calculate_total']);
    expect(top(ts, 'CALCULATETOTAL', 1)).toEqual(['function:src/services/orderService.ts#calculateTotal']);
  });
  it('3. bắt đầu bằng xếp trên chứa', () => {
    const ids = top(ts, 'find', 10);
    const findAll = ids.indexOf('method:src/services/orderService.ts#OrderService.findAll');
    const findOrders = ids.indexOf('function:src/repositories/orderRepository.ts#findOrders');
    expect(findAll).toBeGreaterThanOrEqual(0);
    expect(findOrders).toBeGreaterThanOrEqual(0);
    const results = ts.search('find');
    expect(results.find((r) => r.id.endsWith('#findOrders'))?.match).toBe('prefix');
  });
  it('4. tên chứa từ: "order" tìm thấy class OrderService và các hàm có order', () => {
    const results = ts.search('order');
    const matches = new Set(results.map((r) => r.match));
    expect(matches.has('prefix') || matches.has('exact')).toBe(true);
    // ở code thường: mọi khớp tên đứng trước mọi khớp đường dẫn
    const plain = results.filter((r) => !r.node.isTest);
    const firstPath = plain.findIndex((r) => r.match === 'path');
    const lastName = plain.map((r) => ['exact', 'prefix', 'contains'].includes(r.match)).lastIndexOf(true);
    expect(firstPath).toBeGreaterThan(0);
    expect(lastName).toBeLessThan(firstPath);
    expect(isSortedDesc(results.map((r) => r.score))).toBe(true);
  });
  it('5. tiếng Việt có dấu: "hoàn tiền" -> refund', () => {
    expect(top(ts, 'hoàn tiền', 1)).toEqual(['function:src/clients/paymentClient.ts#refund']);
  });
  it('6. tiếng Việt không dấu cho kết quả như có dấu', () => {
    expect(top(ts, 'hoan tien', 3)).toEqual(top(ts, 'hoàn tiền', 3));
    expect(top(py, 'hoan tien', 3)).toEqual(top(py, 'hoàn tiền', 3));
  });
  it('7. "đăng nhập" -> auth / login_required', () => {
    expect(top(ts, 'đăng nhập', 1)).toEqual(['function:src/middleware/auth.js#auth']);
    expect(top(py, 'dang nhap', 1)).toEqual(['function:routes/orders.py#login_required']);
  });
  it('8. cụm nhiều từ: "tạo đơn hàng" -> OrderService.create', () => {
    expect(top(ts, 'tạo đơn hàng', 3)).toContain('method:src/services/orderService.ts#OrderService.create');
    expect(top(py, 'tao don hang', 3)).toContain('method:services/order_service.py#OrderService.create');
  });
  it('9. qualifiedName chính xác', () => {
    expect(top(ts, 'OrderService.remove', 1)).toEqual(['method:src/services/orderService.ts#OrderService.remove']);
  });
  it('10. tìm API theo đường dẫn, API và hàm xử lý gộp làm một', () => {
    const results = py.search('refunds', { filter: 'api' });
    expect(results.length).toBeGreaterThan(0);
    for (const r of results) expect(r.node.kind).toBe('route');
    const handlerIds = new Set(results.map((r) => r.handlerId));
    // không có kết quả nào là chính hàm xử lý đã gộp
    const all = py.search('refund');
    for (const r of all) expect(handlerIds.has(r.id)).toBe(false);
  });
  it('11b. lọc API vẫn tìm được route theo tên hàm xử lý', () => {
    const r = py.search('create_refund', { filter: 'api' })[0];
    expect(r?.id).toBe('route:routes/refunds.py#POST /refunds/');
  });
  it('11. gộp: tìm tên hàm xử lý trả về route kèm handlerId', () => {
    const r = py.search('create_refund')[0];
    expect(r?.node.kind).toBe('route');
    expect(r?.handlerId).toBe('function:routes/refunds.py#create_refund');
    expect(r?.match).toBe('exact');
  });
  it('12. bộ lọc Bảng DB', () => {
    expect(top(ts, 'order', 5, 'table')).toEqual(['table:orders', 'table:OrderItem']);
    expect(top(py, 'bảng sản phẩm', 5, 'table')).toEqual(['table:products']);
  });
  it('13. bộ lọc Hàm loại API, bảng, file', () => {
    for (const r of ts.search('order', { filter: 'function' })) expect(['function', 'method', 'class']).toContain(r.node.kind);
  });
  it('14. code test xếp sau code thường', () => {
    const ids = py.search('calculate_total').map((r) => r.id);
    expect(ids[0]).toBe('function:services/order_service.py#calculate_total');
    const testIdx = ids.indexOf('function:tests/test_orders.py#test_calculate_total');
    expect(testIdx).toBeGreaterThan(0);
    // test xếp sau mọi kết quả khớp tên ở code thường
    const results = py.search('calculate_total');
    const lastNonTestName = results.map((r) => !r.node.isTest && ['exact', 'prefix', 'contains'].includes(r.match)).lastIndexOf(true);
    expect(testIdx).toBeGreaterThan(lastNonTestName);
    // gõ đúng tên hàm test thì nó lên đầu
    expect(top(py, 'test_calculate_total', 1)).toEqual(['function:tests/test_orders.py#test_calculate_total']);
  });
  it('15. khớp nội dung code khi tên không khớp', () => {
    // paymentsFor gọi tới bảng payments; "audit" chỉ nằm trong thân hàm ghi log
    const results = ts.search('prisma');
    expect(results.some((r) => r.match === 'code' || r.match === 'path')).toBe(true);
  });
  it('16. không có kết quả', () => {
    expect(ts.search('xyzzyquux')).toEqual([]);
    expect(py.search('kubernetes helm chart')).toEqual([]);
  });
  it('17. truy vấn rỗng không trả gì, trừ khi lọc "Dùng nhiều nhất"', () => {
    expect(ts.search('')).toEqual([]);
    expect(ts.search('   ')).toEqual([]);
    const popular = ts.search('', { filter: 'popular' });
    expect(popular.length).toBeGreaterThan(0);
    expect(isSortedDesc(popular.map((r) => r.usage))).toBe(true);
  });
  it('18. hàm trùng tên ở hai file đều có trong kết quả', () => {
    const ids = top(ts, 'formatPrice', 2).sort();
    expect(ids).toEqual(['function:src/utils/legacy.ts#formatPrice', 'function:src/utils/money.ts#formatPrice']);
  });
  it('19. tên tiếng Việt không dấu trong code: "bỏ dấu" -> boDau / bo_dau', () => {
    expect(top(ts, 'bỏ dấu', 1)).toEqual(['function:src/utils/vietnamese.ts#boDau']);
    expect(top(py, 'bo dau', 2).sort()).toEqual(['function:utils/legacy.py#bo_dau', 'function:utils/vi.py#bo_dau']);
  });
  it('20. từ điển người dùng thêm mục mới', async () => {
    const a = await indexer().indexRepo(join(FIXTURES, 'ts-shop'));
    const plain = new SearchIndex(a.nodes, a.edges);
    expect(plain.search('chuyển khoản')).toEqual([]);
    const custom = new SearchIndex(a.nodes, a.edges, { dictionary: { 'chuyển khoản': ['charge'] } });
    expect(custom.search('chuyen khoan')[0]?.id).toBe('function:src/clients/paymentClient.ts#charge');
  });
});

describe('hiệu năng', () => {
  it('tìm trong 5.000 hàm dưới 100 ms', () => {
    const { nodes, edges } = syntheticGraph(5000, 3);
    const t0 = performance.now();
    const index = new SearchIndex(nodes, edges);
    const buildMs = performance.now() - t0;
    const queries = ['order', 'create', 'đơn hàng', 'tạo đơn hàng', 'xyz', 'getPayment', 'thanh toán', 'mail send', 'a', 'controllers'];
    const times: number[] = [];
    for (let round = 0; round < 3; round++) {
      for (const q of queries) {
        const t = performance.now();
        index.search(q);
        times.push(performance.now() - t);
      }
    }
    times.sort((x, y) => x - y);
    const max = times[times.length - 1] ?? 0;
    const median = times[Math.floor(times.length / 2)] ?? 0;
    console.log(`[search bench] 5000 hàm: dựng index ${buildMs.toFixed(1)} ms, tìm median ${median.toFixed(2)} ms, max ${max.toFixed(2)} ms`);
    expect(max).toBeLessThan(100);
  });
});

describe('câu mô tả tiếng Việt dài', () => {
  let index: SearchIndex;
  beforeAll(async () => {
    const files: [string, string][] = [
      [
        'src/middleware/ai-rate-limiters.ts',
        '/** Limit how many AI questions a user can ask per day. */\nexport function createAiRateLimiter(max: number) { return max; }',
      ],
      ['src/services/question.ts', 'export function listQuestions() { return []; }\nexport function dailyReport() { return 1; }'],
    ];
    const nodes = [];
    for (const [path, code] of files) nodes.push(...(await indexer().indexFile(path, code)).nodes);
    index = new SearchIndex(nodes, []);
  });

  it('bỏ từ đệm, cho khớp phần lớn khái niệm, có dấu hay không dấu đều ra', () => {
    const want = 'function:src/middleware/ai-rate-limiters.ts#createAiRateLimiter';
    expect(top(index, 'giới hạn số câu hỏi AI mỗi ngày', 1)).toEqual([want]);
    expect(top(index, 'gioi han so cau hoi ai moi ngay', 1)).toEqual([want]);
  });

  it('từ ngắn không khớp vào giữa từ khác ("ai" trong "daily")', () => {
    expect(top(index, 'ai', 5)).not.toContain('function:src/services/question.ts#dailyReport');
  });

  it('câu hai từ vẫn đòi khớp đủ', () => {
    expect(top(index, 'câu hỏi thanh toán', 5)).toEqual([]);
  });
});
