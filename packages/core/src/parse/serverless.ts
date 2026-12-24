/**
 * Điểm vào serverless khai báo trong file cấu hình:
 *   - Serverless Framework `serverless.yml`: functions.<tên>.handler + events (http, httpApi, sqs, sns, s3, schedule,
 *     eventBridge, stream, websocket, alb...).
 *   - AWS SAM `template.yaml`: Resources kiểu AWS::Serverless::Function (Handler, CodeUri, Events), Globals.Function.
 * Mỗi sự kiện thành một node route (điểm vào) nối tới hàm handler trong file code (tìm theo đường dẫn ứng viên).
 * Không có sự kiện nào: một điểm vào `LAMBDA <tên>`.
 */
import { lineSpan, type ExtractContext, type LanguageAdapter } from './adapter.js';
import { joinRoutePath } from './routePath.js';
import { get, parseYamlLite, str, type YamlValue } from './yamlLite.js';

const CODE_EXTS = ['.ts', '.js', '.mjs', '.cjs', '.mts', '.py', '/index.ts', '/index.js', '/index.mjs', '/__init__.py'];

/** `!GetAtt OrdersQueue.Arn` -> OrdersQueue; `arn:aws:sqs:region:acct:orders` -> orders; `${self:custom.x}` giữ nguyên. */
function resourceName(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const t = raw.trim();
  const tag = /^!(?:GetAtt|Ref|Sub)\s+([^\s.]+)/.exec(t);
  if (tag?.[1]) return tag[1];
  if (t.startsWith('arn:')) return t.split(':').pop();
  return t;
}

function dirOf(file: string): string {
  const i = file.lastIndexOf('/');
  return i < 0 ? '' : file.slice(0, i);
}

function joinPath(...parts: string[]): string {
  const out: string[] = [];
  for (const p of parts.join('/').split('/')) {
    if (!p || p === '.') continue;
    if (p === '..') out.pop();
    else out.push(p);
  }
  return out.join('/');
}

/** `src/handlers/orders.create` -> file ứng viên + tên export `create`. Thử cả src/ thay cho dist|build. */
function handlerTarget(base: string, handler: string): { candidates: string[]; exportName: string } | undefined {
  const dot = handler.lastIndexOf('.');
  if (dot <= 0) return undefined;
  const modulePath = handler.slice(0, dot);
  const exportName = handler.slice(dot + 1);
  if (!/^[A-Za-z_$][\w$]*$/.test(exportName)) return undefined;
  const roots = [joinPath(base, modulePath)];
  const rebased = modulePath.replace(/^(?:\.\/)?(?:dist|build|\.build|out|lib)\//, 'src/');
  if (rebased !== modulePath) roots.push(joinPath(base, rebased));
  // Python: handler `pkg.module.func` dùng dấu chấm cho module.
  if (!modulePath.includes('/') && modulePath.includes('.')) roots.push(joinPath(base, modulePath.replace(/\./g, '/')));
  return { candidates: roots.flatMap((r) => CODE_EXTS.map((ext) => `${r}${ext}`)), exportName };
}

interface EntryPoint {
  name: string;
  line: number;
}

/** Một sự kiện của Serverless Framework -> tên điểm vào. */
function slsEvent(event: YamlValue): EntryPoint | undefined {
  if (event.kind !== 'map') return undefined;
  const [type, value] = [...event.entries.entries()][0] ?? [];
  if (!type || !value) return undefined;
  const line = value.line;
  const scalar = str(value);
  switch (type) {
    case 'http':
    case 'httpApi':
    case 'alb': {
      if (scalar) {
        // `httpApi: 'POST /orders'` hoặc `http: GET orders` hoặc `httpApi: '*'`
        const m = /^([A-Za-z*]+)\s+(\S+)$/.exec(scalar);
        if (m) return { name: `${m[1] === '*' ? 'ANY' : (m[1] ?? 'ANY').toUpperCase()} ${joinRoutePath(m[2])}`, line };
        return { name: `ANY ${scalar === '*' ? '/*' : joinRoutePath(scalar)}`, line };
      }
      const method = str(get(value, 'method')) ?? 'ANY';
      const path = str(get(value, 'path')) ?? str(get(value, 'conditions', 'path')) ?? '/';
      return { name: `${method === '*' ? 'ANY' : method.toUpperCase()} ${joinRoutePath(path)}`, line };
    }
    case 'sqs':
      return { name: `SQS ${resourceName(scalar ?? str(get(value, 'arn')) ?? str(get(value, 'queueName'))) ?? '?'}`, line };
    case 'sns':
      return { name: `SNS ${resourceName(scalar ?? str(get(value, 'topicName')) ?? str(get(value, 'arn'))) ?? '?'}`, line };
    case 's3':
      return { name: `S3 ${scalar ?? str(get(value, 'bucket')) ?? '?'}`, line };
    case 'schedule':
      return { name: `SCHEDULE ${scalar ?? str(get(value, 'rate')) ?? '?'}`, line };
    case 'stream':
      return { name: `STREAM ${resourceName(scalar ?? str(get(value, 'arn'))) ?? '?'}`, line };
    case 'websocket':
      return { name: `WS ${scalar ?? str(get(value, 'route')) ?? '?'}`, line };
    case 'eventBridge':
    case 'cloudwatchEvent':
      return { name: `EVENT ${str(get(value, 'eventBus')) ?? str(get(value, 'pattern', 'source')) ?? type}`, line };
    case 'kafka':
      return { name: `KAFKA ${str(get(value, 'topic')) ?? '?'}`, line };
    default:
      return { name: `${type.toUpperCase()} ${scalar ?? ''}`.trim(), line };
  }
}

/** Một sự kiện của SAM (Events.<tên>: Type + Properties) -> tên điểm vào. */
function samEvent(event: YamlValue): EntryPoint | undefined {
  const type = str(get(event, 'Type'));
  if (!type) return undefined;
  const props = get(event, 'Properties');
  const line = event.line;
  switch (type) {
    case 'Api':
    case 'HttpApi': {
      const method = str(get(props, 'Method')) ?? 'ANY';
      return { name: `${method === 'any' || method === '*' ? 'ANY' : method.toUpperCase()} ${joinRoutePath(str(get(props, 'Path')) ?? '/')}`, line };
    }
    case 'SQS':
      return { name: `SQS ${resourceName(str(get(props, 'Queue'))) ?? '?'}`, line };
    case 'SNS':
      return { name: `SNS ${resourceName(str(get(props, 'Topic'))) ?? '?'}`, line };
    case 'S3':
      return { name: `S3 ${resourceName(str(get(props, 'Bucket'))) ?? '?'}`, line };
    case 'Schedule':
    case 'ScheduleV2':
      return { name: `SCHEDULE ${str(get(props, 'Schedule')) ?? str(get(props, 'ScheduleExpression')) ?? '?'}`, line };
    case 'DynamoDB':
    case 'Kinesis':
      return { name: `STREAM ${resourceName(str(get(props, 'Stream'))) ?? '?'}`, line };
    case 'EventBridgeRule':
    case 'CloudWatchEvent':
      return { name: `EVENT ${str(get(props, 'Pattern', 'source')) ?? type}`, line };
    default:
      return { name: `${type.toUpperCase()}`, line };
  }
}

function addEntryPoints(ctx: ExtractContext, fnName: string, handler: string | undefined, base: string, events: EntryPoint[], fnLine: number): void {
  const target = handler ? handlerTarget(base, handler) : undefined;
  const points = events.length > 0 ? events : [{ name: `LAMBDA ${fnName}`, line: fnLine }];
  for (const p of points) {
    const id = ctx.addSymbol({ kind: 'route', name: p.name, qualifiedName: p.name, from: lineSpan(p.line), parentId: ctx.fileNodeId, doc: `Lambda ${fnName}` });
    if (target) ctx.addRef(id, { head: { type: 'file', candidates: target.candidates }, path: [target.exportName] }, 'handler', lineSpan(p.line));
  }
}

function serverlessFramework(doc: YamlValue, ctx: ExtractContext): void {
  const functions = get(doc, 'functions');
  if (functions?.kind !== 'map') return;
  const base = dirOf(ctx.file);
  for (const [name, fn] of functions.entries) {
    const events = get(fn, 'events');
    const points = events?.kind === 'list' ? events.items.map(slsEvent).filter((e): e is EntryPoint => e !== undefined) : [];
    addEntryPoints(ctx, name, str(get(fn, 'handler')), base, points, fn.line);
  }
}

function sam(doc: YamlValue, ctx: ExtractContext): void {
  const resources = get(doc, 'Resources');
  if (resources?.kind !== 'map') return;
  const globals = get(doc, 'Globals', 'Function');
  const base = dirOf(ctx.file);
  for (const [name, res] of resources.entries) {
    const type = str(get(res, 'Type'));
    if (type !== 'AWS::Serverless::Function' && type !== 'AWS::Lambda::Function') continue;
    const props = get(res, 'Properties');
    const codeUri = str(get(props, 'CodeUri')) ?? str(get(globals, 'CodeUri')) ?? '';
    const handler = str(get(props, 'Handler')) ?? str(get(globals, 'Handler'));
    const events = get(props, 'Events');
    const points = events?.kind === 'map' ? [...events.entries.values()].map(samEvent).filter((e): e is EntryPoint => e !== undefined) : [];
    addEntryPoints(ctx, name, handler, joinPath(base, codeUri), points, res.line);
  }
}

export const serverlessAdapter: LanguageAdapter = {
  id: 'serverless',
  extensions: [],
  fileNames: ['serverless.yml', 'serverless.yaml', 'template.yaml', 'template.yml'],
  extractText(source, ctx) {
    if (ctx.isTest) return;
    const doc = parseYamlLite(source);
    if (!doc) return;
    if (get(doc, 'functions')) serverlessFramework(doc, ctx);
    if (get(doc, 'Resources')) sam(doc, ctx);
  },
};
