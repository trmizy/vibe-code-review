import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { CodeGraph, impactReport, type RepoIndex } from '../src/node.js';
import { djangoPath } from '../src/parse/django.js';
import { fileRouteOf } from '../src/parse/fileRoutes.js';
import { get, parseYamlLite, str } from '../src/parse/yamlLite.js';
import { indexer } from './helpers.js';

const temps: string[] = [];
afterAll(() => {
  for (const t of temps) rmSync(t, { recursive: true, force: true });
});

async function repo(files: Record<string, string>): Promise<RepoIndex> {
  const root = mkdtempSync(join(tmpdir(), 'codemap-fw-'));
  temps.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return indexer().indexRepo(root);
}

/** route -> handler (qualifiedName), sắp xếp để so sánh. */
function routes(index: RepoIndex): string[] {
  const byId = new Map(index.nodes.map((n) => [n.id, n]));
  return index.nodes
    .filter((n) => n.kind === 'route')
    .map((r) => {
      const handlers = index.edges.filter((e) => e.kind === 'handles' && e.from === r.id).map((e) => byId.get(e.to)?.qualifiedName ?? '?');
      return `${r.qualifiedName} -> ${handlers.sort().join(',') || '(tại chỗ)'}`;
    })
    .sort();
}

function apisAffected(index: RepoIndex, id: string): string[] {
  const graph = new CodeGraph(index.nodes, index.edges);
  return impactReport(graph, [id])
    .certain.filter((e) => e.category === 'api')
    .map((e) => e.node.qualifiedName)
    .sort();
}

describe('NestJS', () => {
  it('controller, message pattern, GraphQL; service inject qua constructor', async () => {
    const index = await repo({
      'src/auth.service.ts': 'export class AuthService {\n  changePassword() {}\n  login() {}\n}',
      'src/auth.controller.ts': [
        "import { Controller, Get, Patch, Post } from '@nestjs/common';",
        "import { MessagePattern } from '@nestjs/microservices';",
        "import { AuthService } from './auth.service';",
        "@Controller('me')",
        'export class AuthController {',
        '  constructor(private readonly authService: AuthService) {}',
        "  @Patch('password')",
        "  change() { return this.authService.changePassword(); }",
        "  @Post(['login', 'signin'])",
        '  login() { return this.authService.login(); }',
        '  @Get()',
        '  me() { return 1; }',
        "  @MessagePattern('auth.verify')",
        '  verify() { return 1; }',
        '}',
      ].join('\n'),
      'src/auth.resolver.ts': [
        "import { Resolver, Query, Mutation } from '@nestjs/graphql';",
        "import { AuthService } from './auth.service';",
        '@Resolver()',
        'export class AuthResolver {',
        '  constructor(private authService: AuthService) {}',
        '  @Query(() => String)',
        "  whoami() { return 'x'; }",
        "  @Mutation(() => String, { name: 'updatePassword' })",
        '  changePassword() { return this.authService.changePassword(); }',
        '}',
      ].join('\n'),
    });
    expect(routes(index)).toEqual([
      'GET /me -> AuthController.me',
      'MESSAGE auth.verify -> AuthController.verify',
      'MUTATION updatePassword -> AuthResolver.changePassword',
      'PATCH /me/password -> AuthController.change',
      'POST /me/login -> AuthController.login',
      'QUERY whoami -> AuthResolver.whoami',
    ]);
    expect(apisAffected(index, 'method:src/auth.service.ts#AuthService.changePassword')).toEqual(['MUTATION updatePassword', 'PATCH /me/password']);
  });
});

describe('route theo đường dẫn file', () => {
  it('quy tắc đường dẫn', () => {
    expect(fileRouteOf('apps/web/pages/api/users/[id].ts')).toEqual({ style: 'default', path: '/api/users/:id', verb: 'ANY' });
    expect(fileRouteOf('src/app/(shop)/orders/[id]/route.ts')).toEqual({ style: 'named', path: '/orders/:id' });
    expect(fileRouteOf('app/docs/[...slug]/route.js')).toEqual({ style: 'named', path: '/docs/*slug' });
    expect(fileRouteOf('src/routes/items/[slug]/+server.ts')).toEqual({ style: 'named', path: '/items/:slug' });
    expect(fileRouteOf('server/api/cart/index.post.ts')).toEqual({ style: 'default', path: '/api/cart', verb: 'POST' });
    expect(fileRouteOf('netlify/functions/hello/index.js')).toEqual({ style: 'default', path: '/.netlify/functions/hello', verb: 'ANY', alsoNamed: 'handler' });
    expect(fileRouteOf('api/ping.js')).toEqual({ style: 'default', path: '/api/ping', verb: 'ANY' });
    // Không phải route: code client trong src/api, trang thường, file khai báo kiểu.
    expect(fileRouteOf('src/api/client.ts')).toBeUndefined();
    expect(fileRouteOf('pages/index.tsx')).toBeUndefined();
    expect(fileRouteOf('app/route.d.ts')).toBeUndefined();
  });

  it('handler là export của file (ESM và CommonJS)', async () => {
    const index = await repo({
      'web/pages/api/users/[id].ts': "import { findUser } from '../../../lib/users';\nexport default async function handler(req: any, res: any) { res.json(findUser(req.query.id)); }",
      'web/lib/users.ts': 'export function findUser(id: string) { return id; }',
      'web/app/orders/[id]/route.ts': 'export async function GET() { return load(); }\nexport const POST = async () => 1;\nfunction load() { return 1; }',
      'netlify/functions/hello.js': 'exports.handler = async () => ({ statusCode: 200 });',
      'api/ping.js': 'module.exports = function ping(req, res) { res.end(); };',
    });
    expect(routes(index)).toEqual([
      'ANY /.netlify/functions/hello -> handler',
      'ANY /api/ping -> ping',
      'ANY /api/users/:id -> handler',
      'GET /orders/:id -> GET',
      'POST /orders/:id -> POST',
    ]);
    expect(apisAffected(index, 'function:web/lib/users.ts#findUser')).toEqual(['ANY /api/users/:id']);
  });
});

describe('Django', () => {
  it('đường dẫn path và re_path', () => {
    expect(djangoPath('orders/<int:pk>/', false)).toBe('orders/:pk/');
    expect(djangoPath('<slug>/', false)).toBe(':slug/');
    expect(djangoPath('^legacy/(?P<code>\\w+)/$', true)).toBe('legacy/:code/');
  });

  it('include nhiều tầng, class-based view, router DRF', async () => {
    const index = await repo({
      'manage.py': '',
      'config/__init__.py': '',
      'config/urls.py': "from django.urls import path, include\nfrom shop import views\nurlpatterns = [\n    path('', views.home),\n    path('shop/', include('shop.urls')),\n]",
      'shop/__init__.py': '',
      'shop/urls.py': [
        'from django.urls import path, re_path, include',
        'from . import views',
        'urlpatterns = [',
        "    path('orders/<int:pk>/', views.OrderDetail.as_view(), name='order'),",
        "    re_path(r'^legacy/(?P<code>\\w+)/$', views.legacy),",
        "    path('api/', include('shop.api.urls')),",
        ']',
      ].join('\n'),
      'shop/api/__init__.py': '',
      'shop/api/urls.py': "from rest_framework import routers\nfrom .viewsets import ProductViewSet\nrouter = routers.DefaultRouter()\nrouter.register(r'products', ProductViewSet)\nurlpatterns = router.urls",
      'shop/api/viewsets.py': 'class ProductViewSet:\n    def list(self, request): return price_list()\n    def helper(self): return 1\ndef price_list(): return []',
      'shop/views.py': 'def home(request): return 1\ndef legacy(request, code): return code\nclass OrderDetail:\n    def get(self, request, pk): return load_order(pk)\ndef load_order(pk): return pk',
    });
    expect(routes(index)).toEqual([
      'ANY / -> home',
      'ANY /shop/api/products -> ProductViewSet.list',
      'ANY /shop/api/products/:pk -> ProductViewSet.list',
      'ANY /shop/legacy/:code -> legacy',
      'ANY /shop/orders/:pk -> OrderDetail.get',
    ]);
    expect(apisAffected(index, 'function:shop/views.py#load_order')).toEqual(['ANY /shop/orders/:pk']);
  });
});

describe('gắn tiền tố route qua file khác', () => {
  it('FastAPI include_router, Flask register_blueprint, Express use hai tầng', async () => {
    const index = await repo({
      'fa/pyproject.toml': '',
      'fa/app/__init__.py': '',
      'fa/app/main.py': 'from fastapi import FastAPI\nfrom app.routers import orders\napp = FastAPI()\napp.include_router(orders.router, prefix="/api/orders")',
      'fa/app/routers/__init__.py': '',
      'fa/app/routers/orders.py': 'from fastapi import APIRouter\nrouter = APIRouter()\n@router.get("/{order_id}")\ndef get_order(order_id: int): return order_id',
      'fl/app/__init__.py': 'from flask import Flask\nfrom .auth import bp as auth_bp\ndef create_app():\n    app = Flask(__name__)\n    app.register_blueprint(auth_bp, url_prefix="/auth")\n    return app',
      'fl/app/auth.py': 'from flask import Blueprint\nbp = Blueprint("auth", __name__)\n@bp.route("/login", methods=["POST"])\ndef login(): return "ok"',
      'ex/src/app.ts': "import express from 'express';\nimport apiRouter from './routes/api';\nconst app = express();\napp.use('/api', apiRouter);",
      'ex/src/routes/api.ts': "import { Router } from 'express';\nconst router = Router();\nrouter.use('/users', require('./users'));\nexport default router;",
      'ex/src/routes/users.ts': "import { Router } from 'express';\nimport { show } from '../controllers';\nconst router = Router();\nrouter.get('/:id', show);\nmodule.exports = router;",
      'ex/src/controllers.ts': 'export function show() {}',
    });
    expect(routes(index)).toEqual(['GET /api/orders/{order_id} -> get_order', 'GET /api/users/:id -> show', 'POST /auth/login -> login']);
  });
});

describe('serverless', () => {
  it('đọc YAML tối giản', () => {
    const doc = parseYamlLite('a: 1 # chú thích\nb:\n  - x: "y"\n    z: !GetAtt Q.Arn\n  - plain\nc: [p, q]\n');
    expect(str(get(doc, 'a'))).toBe('1');
    const b = get(doc, 'b');
    expect(b?.kind).toBe('list');
    if (b?.kind !== 'list') return;
    expect(str(get(b.items[0], 'x'))).toBe('y');
    expect(str(get(b.items[0], 'z'))).toBe('!GetAtt Q.Arn');
    expect(str(b.items[1])).toBe('plain');
    expect(get(doc, 'c')?.kind).toBe('list');
  });

  it('serverless.yml (handler build trong dist/ tìm về src/) và SAM template.yaml', async () => {
    const index = await repo({
      'svc/serverless.yml': [
        'service: orders',
        'functions:',
        '  createOrder:',
        '    handler: dist/handlers/orders.create',
        '    events:',
        '      - http:',
        '          path: orders',
        '          method: post',
        "      - httpApi: 'GET /orders/{id}'",
        '  processQueue:',
        '    handler: src/handlers/orders.consume',
        '    events:',
        '      - sqs:',
        '          arn: !GetAtt OrdersQueue.Arn',
        '      - schedule: rate(5 minutes)',
        '  cleanup:',
        '    handler: src/handlers/orders.cleanup',
      ].join('\n'),
      'svc/src/handlers/orders.ts': "import { saveOrder } from '../db';\nexport const create = async (e: any) => saveOrder(e);\nexport async function consume(e: any) { return saveOrder(e); }\nexport const cleanup = () => 1;",
      'svc/src/db.ts': 'export function saveOrder(x: unknown) { return x; }',
      'sam/template.yaml': [
        'Resources:',
        '  HelloFunction:',
        '    Type: AWS::Serverless::Function',
        '    Properties:',
        '      CodeUri: hello_world/',
        '      Handler: app.lambda_handler',
        '      Events:',
        '        Hello:',
        '          Type: Api',
        '          Properties:',
        '            Path: /hello',
        '            Method: get',
        '  Bucket:',
        '    Type: AWS::S3::Bucket',
      ].join('\n'),
      'sam/hello_world/app.py': 'def lambda_handler(event, context):\n    return 1',
      // File YAML khác không được lập chỉ mục.
      '.github/workflows/ci.yml': 'on: push',
    });
    expect(routes(index)).toEqual([
      'GET /hello -> lambda_handler',
      'GET /orders/{id} -> create',
      'LAMBDA cleanup -> cleanup',
      'POST /orders -> create',
      'SCHEDULE rate(5 minutes) -> consume',
      'SQS OrdersQueue -> consume',
    ]);
    expect(index.files).not.toContain('.github/workflows/ci.yml');
    expect(apisAffected(index, 'function:svc/src/db.ts#saveOrder')).toEqual(['GET /orders/{id}', 'POST /orders', 'SCHEDULE rate(5 minutes)', 'SQS OrdersQueue']);
  });

  it('Firebase Functions v1 và v2; chỉ khi file import firebase-functions', async () => {
    const index = await repo({
      'functions/src/index.ts': [
        "import * as functions from 'firebase-functions/v1';",
        "import { onRequest, onCall } from 'firebase-functions/v2/https';",
        "import { onDocumentCreated } from 'firebase-functions/v2/firestore';",
        "import { sendWelcome, tally } from './lib';",
        'export const api = onRequest((req, res) => { res.send(tally()); });',
        'export const addMessage = onCall(async () => tally());',
        "export const welcome = onDocumentCreated('users/{uid}', sendWelcome);",
        "exports.legacy = functions.region('asia-southeast1').firestore.document('orders/{id}').onCreate(sendWelcome);",
      ].join('\n'),
      'functions/src/lib.ts': 'export function sendWelcome() { return 1; }\nexport function tally() { return 2; }',
      'other/src/x.ts': 'export const api = onRequest(() => 1);\nfunction onRequest(f: unknown) { return f; }',
    });
    expect(routes(index)).toEqual([
      'CALLABLE addMessage -> (tại chỗ)',
      'FIRESTORE orders/{id} create -> sendWelcome',
      'FIRESTORE users/{uid} create -> sendWelcome',
      'HTTPS /api -> (tại chỗ)',
    ]);
    expect(apisAffected(index, 'function:functions/src/lib.ts#tally')).toEqual(['CALLABLE addMessage', 'HTTPS /api']);
  });
});
