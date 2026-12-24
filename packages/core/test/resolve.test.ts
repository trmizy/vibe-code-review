import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { CodeGraph, sqlTablesInString, type CodeEdge, type RepoIndex } from '../src/node.js';
import { FIXTURES, indexer } from './helpers.js';

const temps: string[] = [];
afterAll(() => {
  for (const t of temps) rmSync(t, { recursive: true, force: true });
});

async function repo(files: Record<string, string>): Promise<RepoIndex> {
  const root = mkdtempSync(join(tmpdir(), 'codemap-resolve-'));
  temps.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return indexer().indexRepo(root);
}

const fmt = (e: CodeEdge) => `${e.kind} ${e.from} -> ${e.to}${e.confidence === 'inferred' ? ' ?' : ''}`;
const callsOf = (index: RepoIndex) => index.edges.filter((e) => e.kind === 'calls' || e.kind === 'tests').map(fmt).sort();

describe('quy tắc nối lời gọi', () => {
  it('hai hàm trùng tên ở hai file: nối theo import, không nối nhầm', async () => {
    const index = await repo({
      'a/util.ts': 'export function format(x: number) { return String(x); }\nexport function render() {}',
      'b/util.ts': 'export function format(x: number) { return `${x}`; }',
      'main.ts': "import { format } from './b/util';\nexport function main() { return format(1); }",
      'other.ts': 'export function other() { return format(2); }',
    });
    expect(callsOf(index)).toEqual(['calls function:main.ts#main -> function:b/util.ts#format']);
  });

  it('save(), get(), map() không rõ đối tượng: không nối (kể cả khi repo chỉ có một ứng viên)', async () => {
    const index = await repo({
      'store.ts': 'export class Store { save() {} get() {} map() {} archiveAll() {} }',
      'use.ts': [
        'export function use(x: any, y: any, z: any) {',
        '  x.save();',
        '  y.get();',
        '  z.map(() => 1);',
        '  x.archiveAll();',
        '}',
      ].join('\n'),
    });
    // archiveAll là tên hiếm và duy nhất -> được đoán (inferred); save/get/map thì không.
    expect(callsOf(index)).toEqual(['calls function:use.ts#use -> method:store.ts#Store.archiveAll ?']);
  });

  it('cùng file -> import -> kiểu biến -> class cha', async () => {
    const index = await repo({
      'base.ts': 'export class Base { hello() {} }',
      'repo.ts': "import { Base } from './base';\nexport class Repo extends Base { find() {} }",
      'svc.ts': [
        "import { Repo } from './repo';",
        "import * as helpers from './helpers';",
        'function local() {}',
        'export class Svc {',
        '  constructor(private repo: Repo) {}',
        '  run(other: Repo) {',
        '    local();',
        '    helpers.help();',
        '    this.repo.find();',
        '    other.hello();',
        '    const r = new Repo();',
        '    r.find();',
        '  }',
        '}',
      ].join('\n'),
      'helpers.ts': 'export const help = () => 1;',
    });
    expect(callsOf(index)).toEqual([
      // new Repo(): Repo không có constructor riêng nên cạnh trỏ tới class.
      'calls method:svc.ts#Svc.run -> class:repo.ts#Repo',
      'calls method:svc.ts#Svc.run -> function:helpers.ts#help',
      'calls method:svc.ts#Svc.run -> function:svc.ts#local',
      'calls method:svc.ts#Svc.run -> method:base.ts#Base.hello',
      'calls method:svc.ts#Svc.run -> method:repo.ts#Repo.find',
    ]);
  });

  it('alias, default export, require, re-export, tsconfig paths', async () => {
    const index = await repo({
      'tsconfig.json': '{ // comment\n "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"] }, } }',
      'src/lib/math.ts': 'export function add() {}\nexport default function mul() {}',
      'src/lib/index.ts': "export * from './math';\nexport { default as times } from './math';",
      'src/cjs.js': 'function legacy() {}\nmodule.exports = { legacy };',
      'src/app.ts': [
        "import { add as plus } from '@/lib';",
        "import mul from './lib/math';",
        "import { times } from '@/lib/index';",
        "const { legacy } = require('./cjs');",
        'export function app() {',
        '  plus(); mul(); times(); legacy();',
        '}',
      ].join('\n'),
    });
    expect(callsOf(index)).toEqual([
      'calls function:src/app.ts#app -> function:src/cjs.js#legacy',
      'calls function:src/app.ts#app -> function:src/lib/math.ts#add',
      'calls function:src/app.ts#app -> function:src/lib/math.ts#mul',
    ]);
  });

  it('require/import() gán tên trong thân hàm (test nạp module trong it) vẫn nối về module', async () => {
    const index = await repo({
      'src/auth.ts': [
        'export const authService = {',
        '  async changePassword() {},',
        '};',
        'export function logout() {}',
      ].join('\n'),
      'src/util.js': 'function slug() {}\nmodule.exports = { slug };',
      'test/auth.test.ts': [
        "it('đổi mật khẩu', async () => {",
        "  const { authService } = await import('../src/auth');",
        '  await authService.changePassword();',
        '});',
        "it('đăng xuất', async () => {",
        "  const auth = await import('../src/auth');",
        '  auth.logout();',
        '});',
      ].join('\n'),
      'src/job.ts': [
        'export function job() {',
        "  const { slug } = require('./util');",
        '  slug();',
        '}',
      ].join('\n'),
    });
    const calls = callsOf(index);
    expect(calls).toContain('calls function:src/job.ts#job -> function:src/util.js#slug');
    // Cạnh chắc chắn (không có dấu ?): trước đây chỉ là cạnh suy đoán nên test không vào mục "Test nên chạy".
    expect(calls).toContain('tests file:test/auth.test.ts -> method:src/auth.ts#authService.changePassword');
    expect(calls).toContain('tests file:test/auth.test.ts -> function:src/auth.ts#logout');
  });

  it('Python: self, super, kế thừa, import tương đối và import a.b.c', async () => {
    const index = await repo({
      'pkg/__init__.py': '',
      'pkg/base.py': 'class Base:\n    def ping(self):\n        pass\n',
      'pkg/svc.py': [
        'from .base import Base',
        'import pkg.helpers',
        '',
        'class Svc(Base):',
        '    def run(self):',
        '        self.ping()',
        '        self.other()',
        '        pkg.helpers.assist()',
        '',
        '    def other(self):',
        '        super().ping()',
      ].join('\n'),
      'pkg/helpers.py': 'def assist():\n    pass\n',
    });
    expect(callsOf(index)).toEqual([
      'calls method:pkg/svc.py#Svc.other -> method:pkg/base.py#Base.ping',
      'calls method:pkg/svc.py#Svc.run -> function:pkg/helpers.py#assist',
      'calls method:pkg/svc.py#Svc.run -> method:pkg/base.py#Base.ping',
      'calls method:pkg/svc.py#Svc.run -> method:pkg/svc.py#Svc.other',
    ]);
    expect(index.edges.filter((e) => e.kind === 'uses').map(fmt)).toEqual(['uses class:pkg/svc.py#Svc -> class:pkg/base.py#Base']);
  });

  it('hàm truyền làm tham số: router.get("/x", ctrl.list) là handles, middleware là uses', async () => {
    const index = await repo({
      'ctrl.ts': 'export function list() {}\nexport function guard() {}',
      'routes.ts': "import * as ctrl from './ctrl';\nconst router = Router();\nrouter.get('/x', ctrl.guard, ctrl.list);",
    });
    expect(index.edges.filter((e) => e.kind !== 'imports').map(fmt).sort()).toEqual([
      'handles route:routes.ts#GET /x -> function:ctrl.ts#list',
      'uses route:routes.ts#GET /x -> function:ctrl.ts#guard',
    ]);
  });

  it('lời gọi từ code test có kind tests', async () => {
    const index = await repo({
      'src/sum.ts': 'export function sum() {}',
      'src/sum.test.ts': "import { sum } from './sum';\ntest('x', () => { sum(); });",
    });
    expect(callsOf(index)).toEqual(['tests file:src/sum.test.ts -> function:src/sum.ts#sum']);
  });
});

describe('bảng DB', () => {
  it('tên model Prisma trùng tên type TypeScript: dùng type không tính là đụng DB', async () => {
    const root = join(FIXTURES, 'ts-shop');
    const index = await indexer().indexRepo(root);
    const fromDescribe = index.edges.filter((e) => e.from === 'function:src/repositories/orderRepository.ts#describeOrder');
    expect(fromDescribe).toEqual([]);
    // orderService.ts dùng `interface Order` mà không gọi Prisma: không có cạnh tới bảng.
    const dbFromService = index.edges.filter((e) => e.from.includes('orderService.ts') && (e.kind === 'reads' || e.kind === 'writes'));
    expect(dbFromService).toEqual([]);
  });

  it('chuỗi tiếng Anh thường không phải SQL', () => {
    for (const s of [
      'update from the server',
      'Update from the server',
      'select from the list',
      'Select one option',
      'Delete from cart',
      'insert coin',
      'Updating profile set',
      'with love',
    ]) {
      expect(sqlTablesInString(s), s).toBeUndefined();
    }
  });

  it('nhận đúng SQL thật', () => {
    expect(sqlTablesInString('SELECT * FROM orders o JOIN users u ON u.id = o.user_id')).toEqual({ reads: ['orders', 'users'], writes: [] });
    expect(sqlTablesInString('select id, total from public.orders where id = $1')).toEqual({ reads: ['orders'], writes: [] });
    expect(sqlTablesInString('INSERT INTO "audit_log" (msg) VALUES (?)')).toEqual({ reads: [], writes: ['audit_log'] });
    expect(sqlTablesInString('UPDATE products SET name = UPPER(name)')).toEqual({ reads: [], writes: ['products'] });
    expect(sqlTablesInString('delete from sessions where expired = true')).toEqual({ reads: [], writes: ['sessions'] });
  });

  it('SQL trỏ tới bảng không có trong schema: không tạo cạnh', async () => {
    const index = await repo({
      'schema.sql': 'CREATE TABLE users (id int);',
      'q.ts': "export function q(db: any) { return db.query('SELECT * FROM ghosts WHERE id = 1'); }",
    });
    expect(index.edges.filter((e) => e.kind === 'reads')).toEqual([]);
    expect(index.nodes.filter((n) => n.kind === 'table').map((n) => n.id)).toEqual(['table:users']);
  });
});

describe('truy vấn đồ thị', () => {
  it('vòng lặp gọi nhau không làm treo impactOf và findPath', () => {
    const n = (id: string) => ({ id, kind: 'function' as const, name: id, qualifiedName: id, file: 'x.ts', startLine: 1, endLine: 1, isTest: false });
    const e = (from: string, to: string): CodeEdge => ({ from, to, kind: 'calls', confidence: 'certain', evidence: { file: 'x.ts', line: 1 } });
    const g = new CodeGraph([n('a'), n('b'), n('c'), n('d')], [e('a', 'b'), e('b', 'c'), e('c', 'a'), e('c', 'd'), e('d', 'd')]);
    const impact = g.impactOf('a');
    expect(impact.map((i) => [i.node.id, i.depth])).toEqual([['c', 1], ['b', 2]]);
    expect(impact[1]?.path.map((x) => `${x.from}->${x.to}`)).toEqual(['b->c', 'c->a']);
    expect(g.findPath('a', 'd')?.map((x) => `${x.from}->${x.to}`)).toEqual(['a->b', 'b->c', 'c->d']);
    expect(g.findPath('d', 'a')).toBeNull();
  });

  it('callersOf, calleesOf, impactOf, findPath trên fixture (API -> hàm -> bảng)', async () => {
    const index = await indexer().indexRepo(join(FIXTURES, 'ts-shop'));
    const g = new CodeGraph(index.nodes, index.edges);
    const create = 'method:src/services/orderService.ts#OrderService.create';
    expect(g.callersOf(create).map((c) => c.node.id)).toEqual(['route:src/routes/orders.ts#POST /api/orders']);
    expect(g.calleesOf(create).map((c) => c.node.id)).toEqual(['method:src/services/orderService.ts#OrderService.nextId']);

    const impact = g.impactOf('table:payments');
    expect(impact.map((i) => i.node.id)).toEqual([
      'function:src/repositories/orderRepository.ts#paymentsFor',
      'method:src/services/reportService.ts#ReportService.payments',
    ]);

    const ping = g.impactOf('function:src/services/reportService.ts#ping');
    expect(ping.map((i) => i.node.id)).toEqual(['function:src/services/reportService.ts#pong']);

    const path = g.findPath('route:src/routes/orders.ts#GET /api/orders', 'method:src/services/orderService.ts#OrderService.findAll');
    expect(path?.map((x) => x.kind)).toEqual(['handles', 'calls']);
  });
});

describe('ORM Python', () => {
  it('SQLModel table=True, select(Model), session.add(Model(...)), Flask-SQLAlchemy db.Model', async () => {
    const index = await repo({
      'models.py': [
        'from sqlmodel import SQLModel, Field',
        'from flask_sqlalchemy import SQLAlchemy',
        'db = SQLAlchemy()',
        '',
        'class Hero(SQLModel, table=True):',
        '    id: int = Field(primary_key=True)',
        '',
        'class HeroBase(SQLModel):',
        '    name: str',
        '',
        'class UserAccount(db.Model):',
        '    id = db.Column(db.Integer, primary_key=True)',
      ].join('\n'),
      'crud.py': [
        'from sqlmodel import select',
        'from models import Hero, UserAccount',
        '',
        'def list_heroes(session):',
        '    return session.exec(select(Hero)).all()',
        '',
        'def add_hero(session):',
        '    session.add(Hero(id=1))',
        '',
        'def users():',
        '    return UserAccount.query.filter_by(id=1).all()',
      ].join('\n'),
    });
    expect(index.nodes.filter((n) => n.kind === 'table').map((n) => n.id).sort()).toEqual(['table:hero', 'table:user_account']);
    expect(index.edges.filter((e) => e.kind === 'reads' || e.kind === 'writes').map(fmt).sort()).toEqual([
      'reads function:crud.py#list_heroes -> table:hero',
      'reads function:crud.py#users -> table:user_account',
      'writes function:crud.py#add_hero -> table:hero',
    ]);
  });
});
