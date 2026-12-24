import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { RepoIndex } from '../src/node.js';
import { pluralize, snakeCase } from '../src/parse/tsDb.js';
import { indexer } from './helpers.js';

const temps: string[] = [];
afterAll(() => {
  for (const t of temps) rmSync(t, { recursive: true, force: true });
});

async function repo(files: Record<string, string>): Promise<RepoIndex> {
  const root = mkdtempSync(join(tmpdir(), 'codemap-db-'));
  temps.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return indexer().indexRepo(root);
}

/** `<tên hàm> reads|writes <bảng>`, sắp xếp. */
function access(index: RepoIndex): string[] {
  const byId = new Map(index.nodes.map((n) => [n.id, n]));
  return index.edges
    .filter((e) => e.kind === 'reads' || e.kind === 'writes')
    .map((e) => `${byId.get(e.from)?.qualifiedName ?? e.from} ${e.kind} ${byId.get(e.to)?.name ?? e.to}`)
    .sort();
}

const tables = (index: RepoIndex) => index.nodes.filter((n) => n.kind === 'table').map((n) => n.name).sort();

describe('quy ước tên', () => {
  it('số nhiều và snake_case', () => {
    expect(pluralize('User')).toBe('users');
    expect(pluralize('Category')).toBe('categories');
    expect(pluralize('Box')).toBe('boxes');
    expect(snakeCase('OrderItem')).toBe('order_item');
    expect(snakeCase('HTTPLog')).toBe('http_log');
  });
});

describe('TypeScript/JavaScript', () => {
  it('ORM: TypeORM, NestJS Mongoose, Mongoose, Drizzle, Sequelize', async () => {
    const index = await repo({
      'src/entities.ts': "import { Entity } from 'typeorm';\n@Entity('app_users')\nexport class User {}\n@Entity()\nexport class OrderItem {}",
      'src/user.service.ts': [
        "import { Repository, DataSource } from 'typeorm';",
        "import { User, OrderItem } from './entities';",
        'export class UserService {',
        '  constructor(private readonly users: Repository<User>, private ds: DataSource) {}',
        '  list() { return this.users.find(); }',
        '  addItem() { return this.ds.getRepository(OrderItem).save({}); }',
        '}',
      ].join('\n'),
      'src/cat.schema.ts': "import { Schema } from '@nestjs/mongoose';\n@Schema()\nexport class Cat {}",
      'src/cats.service.ts': [
        "import { Model } from 'mongoose';",
        "import { Cat, CatDocument } from './cat.schema';",
        'export class CatsService {',
        '  constructor(private catModel: Model<CatDocument>) {}',
        '  all() { return this.catModel.find().exec(); }',
        '}',
      ].join('\n'),
      'src/models.ts': [
        "import mongoose from 'mongoose';",
        "import { pgTable, serial } from 'drizzle-orm/pg-core';",
        "import { Sequelize, Model } from 'sequelize';",
        "const sequelize = new Sequelize('sqlite::memory:');",
        "export const Post = mongoose.model('Post', new mongoose.Schema({}));",
        "export const invoices = pgTable('invoices', { id: serial('id') });",
        "export const Tag = sequelize.define('Tag', {}, { tableName: 'tags' });",
        'export class Comment extends Model {}',
        "Comment.init({}, { sequelize, tableName: 'comments' });",
      ].join('\n'),
      'src/index.ts': "export * from './models';",
      'src/repo.ts': [
        "import { Post, invoices, Tag, Comment } from './index';",
        'declare const db: any;',
        'export function posts() { return Post.find({}); }',
        'export function addPost() { return Post.create({}); }',
        'export function bills() { return db.select().from(invoices); }',
        'export function addBill() { return db.insert(invoices).values({}); }',
        'export function tagList() { return Tag.findAll(); }',
        'export function dropComments() { return Comment.destroy({ where: {} }); }',
      ].join('\n'),
    });
    expect(tables(index)).toEqual(['app_users', 'cats', 'comments', 'invoices', 'order_item', 'posts', 'tags']);
    expect(access(index)).toEqual([
      'CatsService.all reads cats',
      'UserService.addItem writes order_item',
      'UserService.list reads app_users',
      'addBill writes invoices',
      'addPost writes posts',
      'bills reads invoices',
      'dropComments writes comments',
      'posts reads posts',
      'tagList reads tags',
    ]);
  });

  it('collection theo nơi dùng: MongoDB, Knex, Supabase, Firestore, DynamoDB; không nhận nhầm', async () => {
    const index = await repo({
      'src/repo.ts': [
        "import { getDocs, collection, setDoc, doc, getFirestore } from 'firebase/firestore';",
        "import { PutCommand, GetCommand } from '@aws-sdk/lib-dynamodb';",
        'declare const knex: any, supabase: any, mongo: any, ddb: any, fs: any, cache: any;',
        "export function k() { return knex('audit_logs').where({ a: 1 }).select('*'); }",
        "export function kw() { return knex('audit_logs').insert({}); }",
        "export function sb() { return supabase.from('profiles').select('*').eq('id', 1); }",
        "export function mg() { return mongo.db('app').collection('events').find({}).toArray(); }",
        "export function mgw(filter: unknown) { return mongo.collection('events').updateOne(filter, {}); }",
        "export function fsr() { return getDocs(collection(getFirestore(), 'rooms')); }",
        "export function fsw() { return setDoc(doc(getFirestore(), 'rooms', 'x'), {}); }",
        "export function fsNs() { return fs.collection('chats').doc('a').get(); }",
        "export function dyn() { return ddb.send(new PutCommand({ TableName: 'Orders', Item: {} })); }",
        "export function dynr() { return ddb.send(new GetCommand({ TableName: 'Orders', Key: {} })); }",
        "export function docClient() { return ddb.put({ TableName: 'Carts', Item: {} }); }",
        "export function noise(list: number[], key: string) { Array.from('abc'); list.find((x) => x > 1); cache.delete(key); cache.get('k'); return Math.max(1, 2); }",
      ].join('\n'),
    });
    expect(tables(index)).toEqual(['Carts', 'Orders', 'audit_logs', 'chats', 'events', 'profiles', 'rooms']);
    expect(access(index)).toEqual([
      'docClient writes Carts',
      'dyn writes Orders',
      'dynr reads Orders',
      'fsNs reads chats',
      'fsr reads rooms',
      'fsw writes rooms',
      'k reads audit_logs',
      'kw writes audit_logs',
      'mg reads events',
      'mgw writes events',
      'sb reads profiles',
    ]);
  });
});

describe('Python', () => {
  it('PyMongo, Firestore, boto3 DynamoDB, Peewee, Tortoise; không nhận nhầm dict/list', async () => {
    const index = await repo({
      'store.py': [
        'import boto3',
        'from pymongo import MongoClient',
        'db = MongoClient().app',
        'dynamodb = boto3.resource("dynamodb")',
        'orders_table = dynamodb.Table("orders")',
        'client = boto3.client("dynamodb")',
        'def users():',
        '    return db.users.find({})',
        'def add_user(u):',
        '    return db["users"].insert_one(u)',
        'def rooms(fs):',
        '    return fs.collection("rooms").document("a").get()',
        'def save_order(o):',
        '    return orders_table.put_item(Item=o)',
        'def load_order(k):',
        '    return client.get_item(TableName="orders", Key=k)',
        'def noise(d, lst):',
        '    d.get("x")',
        '    lst.count(1)',
        '    return dict(a=1).update({})',
      ].join('\n'),
      'pw.py': 'from peewee import Model, CharField\nclass Person(Model):\n    name = CharField()\n    class Meta:\n        table_name = "people"\ndef people():\n    return Person.select()\ndef add_person():\n    return Person.create(name="a")',
      'tt.py': 'from tortoise.models import Model\nclass Event(Model):\n    pass\nasync def events():\n    return await Event.filter(name="x")',
    });
    expect(tables(index)).toEqual(['event', 'orders', 'people', 'rooms', 'users']);
    expect(access(index)).toEqual([
      'add_person writes people',
      'add_user writes users',
      'events reads event',
      'load_order reads orders',
      'people reads people',
      'rooms reads rooms',
      'save_order writes orders',
      'users reads users',
    ]);
  });
});
