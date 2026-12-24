import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { CodeGraph, impactReport, type CodeNode, type RepoIndex } from '../src/node.js';
import { matchOutbound } from '../src/resolve/outbound.js';
import { indexer } from './helpers.js';

const temps: string[] = [];
afterAll(() => {
  for (const t of temps) rmSync(t, { recursive: true, force: true });
});

async function repo(files: Record<string, string>): Promise<RepoIndex> {
  const root = mkdtempSync(join(tmpdir(), 'codemap-ms-'));
  temps.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return indexer().indexRepo(root);
}

/** Cạnh suy đoán tới route: `from-qualifiedName -kind-> route`. */
function linksToRoutes(index: RepoIndex): string[] {
  const byId = new Map(index.nodes.map((n) => [n.id, n]));
  return index.edges
    .filter((e) => byId.get(e.to)?.kind === 'route' && e.kind !== 'handles')
    .map((e) => `${byId.get(e.from)?.qualifiedName ?? '?'} -${e.kind}/${e.confidence}-> ${byId.get(e.to)?.qualifiedName ?? '?'}`)
    .sort();
}

function routeNames(index: RepoIndex): string[] {
  return index.nodes.filter((n) => n.kind === 'route').map((n) => n.qualifiedName).sort();
}

function nodeId(index: RepoIndex, qualifiedName: string, kind?: string): string {
  const n = index.nodes.find((x) => x.qualifiedName === qualifiedName && (!kind || x.kind === kind));
  if (!n) throw new Error(`không thấy ${qualifiedName}`);
  return n.id;
}

describe('matchOutbound', () => {
  const route = (id: string, qualifiedName: string): CodeNode => ({ id, qualifiedName, name: qualifiedName, kind: 'route' }) as CodeNode;
  const routes = [route('r1', 'GET /api/orders/:id'), route('r2', 'POST /api/orders'), route('r3', 'ANY /api/users'), route('r4', 'MESSAGE get_user')];

  it('khớp method + path, tham số khớp mọi đoạn, ANY nhận mọi method', () => {
    const hits = matchOutbound(
      [
        { from: 'a', line: 1, http: { method: 'GET', path: '/api/orders/:p', prefixUnknown: false } },
        { from: 'b', line: 1, http: { method: 'DELETE', path: '/api/users', prefixUnknown: false } },
        { from: 'c', line: 1, http: { method: 'PUT', path: '/api/orders', prefixUnknown: false } },
        { from: 'd', line: 1, message: { channel: 'get_user', kinds: ['MESSAGE'] } },
      ],
      routes,
    );
    expect(hits.map(([f, r]) => `${f.from}->${r.id}`).sort()).toEqual(['a->r1', 'b->r3', 'd->r4']);
  });

  it('tiền tố không biết: so phần đuôi; quá nhiều ứng viên thì bỏ', () => {
    const tail = matchOutbound([{ from: 'a', line: 1, http: { method: 'POST', path: '/orders', prefixUnknown: true } }], routes);
    expect(tail.map(([, r]) => r.id)).toEqual(['r2']);
    const many = matchOutbound(
      [{ from: 'a', line: 1, http: { method: 'GET', path: '/:p', prefixUnknown: true } }],
      ['/a', '/b', '/c', '/d'].map((p, i) => route(`x${i}`, `GET ${p}`)),
    );
    expect(many).toEqual([]);
  });
});

describe('HTTP client -> route', () => {
  it('axios/fetch ở frontend nối tới route Express; impact của handler thấy client trong phần suy đoán', async () => {
    const index = await repo({
      'server/app.js': [
        "const express = require('express');",
        "const orders = require('./orders');",
        'const app = express();',
        "app.use('/api/orders', orders);",
      ].join('\n'),
      'server/orders.js': [
        "const router = require('express').Router();",
        "router.get('/:id', function getOrder(req, res) {});",
        "router.post('/', function createOrder(req, res) {});",
        'module.exports = router;',
      ].join('\n'),
      'web/api.ts': [
        "import axios from 'axios';",
        'const BASE = process.env.API_URL;',
        'export function loadOrder(id: string) { return axios.get(`/api/orders/${id}`); }',
        "export function saveOrder(o: unknown) { return fetch(BASE + '/api/orders', { method: 'POST', body: JSON.stringify(o) }); }",
        "export function other() { return fetch('https://example.com/unrelated'); }",
      ].join('\n'),
    });
    expect(linksToRoutes(index)).toEqual([
      'loadOrder -calls/inferred-> GET /api/orders/:id',
      'saveOrder -calls/inferred-> POST /api/orders',
    ]);
    const graph = new CodeGraph(index.nodes, index.edges);
    const report = impactReport(graph, [nodeId(index, 'GET /api/orders/:id', 'route')]);
    expect(report.inferred.map((e) => e.node.qualifiedName)).toContain('loadOrder');
  });

  it('supertest trong test tạo cạnh tests', async () => {
    const index = await repo({
      'src/app.ts': ["import express from 'express';", 'export const app = express();', "app.get('/health', function health(req, res) {});"].join('\n'),
      'test/app.test.ts': [
        "import request from 'supertest';",
        "import { app } from '../src/app';",
        "it('ok', async () => { await request(app).get('/health').expect(200); });",
      ].join('\n'),
    });
    expect(linksToRoutes(index).filter((l) => l.includes('-tests/'))).toHaveLength(1);
  });
});

describe('message và queue', () => {
  it('ClientProxy.send -> @MessagePattern; BullMQ add -> Worker và @Processor', async () => {
    const index = await repo({
      'users/users.controller.ts': [
        "import { Controller } from '@nestjs/common';",
        "import { MessagePattern } from '@nestjs/microservices';",
        '@Controller()',
        'export class UsersController {',
        "  @MessagePattern('get_user')",
        '  getUser() {}',
        '}',
      ].join('\n'),
      'gateway/gateway.service.ts': [
        "import { Inject } from '@nestjs/common';",
        "import { ClientProxy } from '@nestjs/microservices';",
        "import { InjectQueue } from '@nestjs/bullmq';",
        "import { Queue } from 'bullmq';",
        'export class GatewayService {',
        "  constructor(@Inject('USERS') private readonly usersClient: ClientProxy, @InjectQueue('reports') private reportQueue: Queue) {}",
        "  user(id: string) { return this.usersClient.send('get_user', { id }); }",
        "  report() { return this.reportQueue.add('daily', {}); }",
        '}',
      ].join('\n'),
      'mail/producer.ts': [
        "import { Queue } from 'bullmq';",
        "const emails = new Queue('emails');",
        "export function signup() { return emails.add('welcome', {}); }",
      ].join('\n'),
      'mail/worker.ts': [
        "import { Worker } from 'bullmq';",
        'export function sendMail(job: unknown) {}',
        "new Worker('emails', sendMail);",
      ].join('\n'),
      'reports/report.processor.ts': [
        "import { Processor, WorkerHost } from '@nestjs/bullmq';",
        "@Processor('reports')",
        'export class ReportProcessor extends WorkerHost {',
        '  async process() {}',
        '}',
      ].join('\n'),
    });
    expect(routeNames(index)).toEqual(['MESSAGE get_user', 'QUEUE emails', 'QUEUE reports']);
    expect(linksToRoutes(index)).toEqual([
      'GatewayService.report -calls/inferred-> QUEUE reports',
      'GatewayService.user -calls/inferred-> MESSAGE get_user',
      'signup -calls/inferred-> QUEUE emails',
    ]);
    const handles = index.edges.filter((e) => e.kind === 'handles').map((e) => `${e.from.split('#')[1]} -> ${e.to.split('#')[1]}`).sort();
    expect(handles).toEqual(['MESSAGE get_user -> UsersController.getUser', 'QUEUE emails -> sendMail', 'QUEUE reports -> ReportProcessor.process']);
  });

  it('amqplib sendToQueue -> consume', async () => {
    const index = await repo({
      'a.js': ["const amqp = require('amqplib');", "function publish(ch) { ch.sendToQueue('jobs', Buffer.from('x')); }", 'module.exports = { publish };'].join('\n'),
      'b.js': ["const amqp = require('amqplib');", 'function onJob(msg) {}', "async function start(ch) { ch.consume('jobs', onJob); }", 'module.exports = { start };'].join('\n'),
    });
    expect(linksToRoutes(index)).toEqual(['publish -calls/inferred-> QUEUE jobs']);
  });
});

describe('Python', () => {
  it('requests/httpx -> route FastAPI; TestClient trong test tạo cạnh tests; Celery .delay gọi tới task', async () => {
    const index = await repo({
      'svc/main.py': [
        'from fastapi import FastAPI',
        'app = FastAPI()',
        '@app.get("/orders/{order_id}")',
        'def get_order(order_id: int):',
        '    return {}',
      ].join('\n'),
      'worker/tasks.py': ['from celery import shared_task', '@shared_task', 'def send_email(to):', '    pass'].join('\n'),
      'web/client.py': [
        'import requests',
        'from worker.tasks import send_email',
        'BASE = "http://orders"',
        'def fetch_order(order_id):',
        '    send_email.delay("a@b.c")',
        '    return requests.get(f"{BASE}/orders/{order_id}").json()',
      ].join('\n'),
      'tests/test_main.py': [
        'from fastapi.testclient import TestClient',
        'from svc.main import app',
        'client = TestClient(app)',
        'def test_get():',
        '    client.get("/orders/1")',
      ].join('\n'),
    });
    expect(linksToRoutes(index)).toEqual([
      'fetch_order -calls/inferred-> GET /orders/{order_id}',
      'test_get -tests/inferred-> GET /orders/{order_id}',
    ]);
    const calls = index.edges.filter((e) => e.kind === 'calls' && e.to.endsWith('#send_email')).map((e) => e.from);
    expect(calls).toEqual(['function:web/client.py#fetch_order']);
  });

  it('kafka producer.send -> KAFKA của serverless; pika publish -> basic_consume', async () => {
    const index = await repo({
      'serverless.yml': [
        'service: s',
        'functions:',
        '  onOrder:',
        '    handler: handlers.on_order',
        '    events:',
        '      - kafka:',
        '          topic: orders',
      ].join('\n'),
      'handlers.py': 'def on_order(event, context):\n    pass',
      'producer.py': ['from kafka import KafkaProducer', 'producer = KafkaProducer()', 'def publish():', '    producer.send("orders", b"x")'].join('\n'),
      'rabbit.py': [
        'import pika',
        'def handle(ch, method, props, body):',
        '    pass',
        'def start(channel):',
        '    channel.basic_consume(queue="jobs", on_message_callback=handle)',
        'def enqueue(channel):',
        '    channel.basic_publish(exchange="", routing_key="jobs", body=b"x")',
      ].join('\n'),
    });
    expect(linksToRoutes(index)).toEqual(['enqueue -calls/inferred-> QUEUE jobs', 'publish -calls/inferred-> KAFKA orders']);
  });
});

describe('monorepo nhiều service (lỗi thấy khi chạy trên repo thật)', () => {
  it('đoán theo tên không nối sang service khác; route viết cố định thắng route có tham số', async () => {
    const index = await repo({
      'services/fitness/package.json': '{"name":"fitness"}',
      'services/fitness/src/importer.ts': [
        'export function startImportBatch(h: any) {',
        '  h.finalizeImport("COMPLETED");',
        '  h.tally();',
        '}',
      ].join('\n'),
      'services/gym/package.json': '{"name":"gym"}',
      'services/gym/src/store.ts': [
        'export const store = {',
        '  finalizeImport(status: string) {},',
        '};',
        'export class Counter { tally() {} }',
      ].join('\n'),
      'services/gym/src/use.ts': 'export function local(c: any) { c.tally(); }',
      'services/session/package.json': '{"name":"session"}',
      'services/session/src/session.routes.ts': [
        "import { Router } from 'express';",
        'const router = Router();',
        "router.get('/sessions/no-show-reports', listNoShow);",
        "router.get('/sessions/:id', getSession);",
        'function listNoShow() {}',
        'function getSession() {}',
        'export default router;',
      ].join('\n'),
      'apps/web/package.json': '{"name":"web"}',
      'apps/web/src/sessionService.ts': [
        "export async function listNoShowReports() { return fetch('/sessions/no-show-reports'); }",
        "export async function getOne(id: string) { return fetch(`/sessions/${id}`); }",
      ].join('\n'),
    });
    const byId = new Map(index.nodes.map((n) => [n.id, n]));
    const inferredCalls = index.edges
      .filter((e) => e.confidence === 'inferred' && byId.get(e.to)?.kind !== 'route')
      .map((e) => `${byId.get(e.from)?.file} -> ${byId.get(e.to)?.qualifiedName}`)
      .sort();
    // `tally` trong service gym vẫn được đoán; từ service fitness thì không đoán sang gym.
    expect(inferredCalls).toEqual(['services/gym/src/use.ts -> Counter.tally']);
    expect(linksToRoutes(index)).toEqual([
      'getOne -calls/inferred-> GET /sessions/:id',
      'listNoShowReports -calls/inferred-> GET /sessions/no-show-reports',
    ]);
  });

  it('bảng trùng tên ở hai service là hai bảng; truy cập nối vào bảng cùng service', async () => {
    const schema = (model: string) => `model ${model} {\n  id Int @id\n  @@map("audit_logs")\n}\n`;
    const index = await repo({
      'services/ai/package.json': '{"name":"ai"}',
      'services/ai/prisma/schema.prisma': schema('AuditLog'),
      'services/ai/src/audit.ts': "import { prisma } from './db';\nexport function writeAi() { return prisma.auditLog.create({ data: {} }); }",
      'services/ai/src/db.ts': 'export const prisma: any = {};',
      'services/gym/package.json': '{"name":"gym"}',
      'services/gym/prisma/schema.prisma': schema('AuditLog'),
      'services/gym/src/audit.ts': "import { prisma } from './db';\nexport function readGym() { return prisma.auditLog.findMany(); }",
      'services/gym/src/db.ts': 'export const prisma: any = {};',
    });
    const tables = index.nodes.filter((n) => n.kind === 'table').map((n) => `${n.id} ${n.qualifiedName}`).sort();
    expect(tables).toEqual(['table:audit_logs@services/ai ai/audit_logs', 'table:audit_logs@services/gym gym/audit_logs']);
    const byId = new Map(index.nodes.map((n) => [n.id, n]));
    const db = index.edges.filter((e) => e.kind === 'reads' || e.kind === 'writes').map((e) => `${byId.get(e.from)?.qualifiedName} -${e.kind}-> ${e.to}`).sort();
    expect(db).toEqual(['readGym -reads-> table:audit_logs@services/gym', 'writeAi -writes-> table:audit_logs@services/ai']);
  });
});
