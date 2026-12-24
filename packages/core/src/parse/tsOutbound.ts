/**
 * Lời gọi ra ngoài trong TS/JS (đợt microservice):
 *   HTTP: fetch / $fetch / ofetch, axios (kể cả instance và axios({ url, method })), got, ky, superagent,
 *         Angular HttpClient (`this.http.get`), supertest (`request(app).get`), client tự đặt tên api/client/http.
 *   Message: NestJS ClientProxy (`send` -> MESSAGE, `emit` -> EVENT), BullMQ/Bull `queue.add`, kafkajs `producer.send`,
 *            amqplib `sendToQueue`, Google Pub/Sub `topic('x').publishMessage`, AWS SNS/SQS command có tên literal.
 * Chỉ nhận đường dẫn/kênh viết bằng chuỗi hoặc template (phần `${...}` thành tham số).
 */
import { namedChildren, stringLiteralValue } from './adapter.js';
import type { OutboundFact } from './facts.js';
import type { SyntaxNode } from './treeSitter.js';

const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'del', 'head', 'options']);
const FETCH_FNS = new Set(['fetch', '$fetch', 'ofetch', 'useFetch', 'useLazyFetch']);
/** Tên bên nhận trông như HTTP client. */
const CLIENT_NAME = /^(axios|got|ky|superagent|request|agent|http|https|api|client|apiclient|httpclient|instance|axiosinstance|\$http|\$axios|\$api|ofetch|fetcher|backend|service)$/i;
const SUPERTEST_FNS = new Set(['request', 'supertest', 'agent']);

type Out = Omit<OutboundFact, 'from' | 'line'>;

function args(call: SyntaxNode): SyntaxNode[] {
  const a = call.childForFieldName('arguments');
  return a ? namedChildren(a).filter((x) => x.type !== 'comment') : [];
}

function strip(node: SyntaxNode | null | undefined): SyntaxNode | null {
  let cur = node ?? null;
  while (cur && ['parenthesized_expression', 'await_expression', 'as_expression', 'non_null_expression'].includes(cur.type)) cur = cur.namedChild(0);
  return cur;
}

/**
 * URL viết bằng chuỗi/template -> đường dẫn. `${id}` thành `:p`; phần đầu là biến (`${BASE}/x`) thì đánh dấu prefixUnknown;
 * URL đầy đủ bỏ scheme + host.
 */
export function urlPath(node: SyntaxNode | null | undefined): { path: string; prefixUnknown: boolean } | undefined {
  const n = strip(node);
  if (!n) return undefined;
  let text: string | undefined;
  let prefixUnknown = false;
  if (n.type === 'string') text = stringLiteralValue(n);
  else if (n.type === 'template_string') {
    // `${BASE}/orders/${id}` -> '/orders/:p' (phần đầu là biến -> chỉ so phần đuôi)
    const raw = n.text.slice(1, -1);
    prefixUnknown = raw.startsWith('${');
    text = raw.replace(/^\$\{[^}]*\}/, '').replace(/\$\{[^}]*\}/g, ':p');
    if (text === '') return undefined;
  } else if (n.type === 'binary_expression') {
    // BASE_URL + '/orders'
    const right = stringLiteralValue(n.childForFieldName('right'));
    if (right !== undefined && n.childForFieldName('operator')?.text === '+') return urlPath0(right, true);
    return undefined;
  }
  if (text === undefined) return undefined;
  return urlPath0(text, prefixUnknown);
}

function urlPath0(raw: string, prefixUnknown: boolean): { path: string; prefixUnknown: boolean } | undefined {
  let t = raw.trim();
  const full = /^https?:\/\/[^/]+(\/.*)?$/i.exec(t);
  if (full) {
    t = full[1] ?? '/';
    // Host là tên service/biến: phần đường dẫn vẫn đủ để so.
  } else if (!t.startsWith('/')) {
    if (!/^[\w.:-]+(\/|$)/.test(t)) return undefined;
    t = `/${t}`;
    prefixUnknown = true;
  }
  t = t.replace(/[?#].*$/, '');
  if (!/[A-Za-z]/.test(t)) return undefined;
  return { path: t, prefixUnknown };
}

/** `{ method: 'POST' }` trong tham số tuỳ chọn. */
function optionMethod(node: SyntaxNode | null | undefined): string | undefined {
  const obj = strip(node);
  if (obj?.type !== 'object') return undefined;
  for (const pair of namedChildren(obj)) {
    if (pair.type === 'pair' && pair.childForFieldName('key')?.text.replace(/['"]/g, '') === 'method') {
      return stringLiteralValue(pair.childForFieldName('value'))?.toUpperCase();
    }
  }
  return undefined;
}

function optionValue(node: SyntaxNode | null | undefined, key: string): SyntaxNode | undefined {
  const obj = strip(node);
  if (obj?.type !== 'object') return undefined;
  for (const pair of namedChildren(obj)) {
    if (pair.type === 'pair' && pair.childForFieldName('key')?.text.replace(/['"]/g, '') === key) return pair.childForFieldName('value') ?? undefined;
  }
  return undefined;
}

/** Tên gốc (bỏ `this.`) của bên nhận: `this.http` -> `http`, `api` -> `api`, `request(app)` -> `request()`. */
function receiverName(node: SyntaxNode): string {
  if (node.type === 'member_expression') return node.childForFieldName('property')?.text ?? '';
  if (node.type === 'call_expression') return `${node.childForFieldName('function')?.text ?? ''}()`;
  return node.text;
}

/** Tên cuối của chuỗi `arn:aws:sns:region:acct:orders` hoặc URL queue `https://sqs.../acct/orders`. */
function awsName(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  return raw.split(/[:/]/).filter(Boolean).pop();
}

/**
 * Lời gọi ra ngoài của một call expression. `queueOf(name)`: biến/field giữ queue BullMQ -> tên queue.
 */
export function outboundOfCall(call: SyntaxNode, queueOf: (receiver: string) => string | undefined): Out | undefined {
  const fn = call.childForFieldName('function');
  const a = args(call);
  if (!fn) return undefined;

  if (fn.type === 'identifier') {
    if (FETCH_FNS.has(fn.text)) {
      const url = urlPath(a[0]);
      return url ? { http: { method: optionMethod(a[1]) ?? 'GET', ...url } } : undefined;
    }
    if (fn.text === 'axios' || fn.text === 'got' || fn.text === 'ky') {
      // axios({ url, method }) | axios('/x', { method }) | got('/x')
      const url = urlPath(optionValue(a[0], 'url')) ?? urlPath(a[0]);
      return url ? { http: { method: optionMethod(a[0]) ?? optionMethod(a[1]) ?? 'GET', ...url } } : undefined;
    }
    return undefined;
  }
  if (fn.type !== 'member_expression') return undefined;
  const op = fn.childForFieldName('property')?.text ?? '';
  const receiver = strip(fn.childForFieldName('object'));
  if (!receiver) return undefined;
  const rname = receiverName(receiver);

  // HTTP
  if (HTTP_METHODS.has(op)) {
    const isClient =
      CLIENT_NAME.test(rname) ||
      /(api|client|http)$/i.test(rname) ||
      (receiver.type === 'call_expression' && SUPERTEST_FNS.has(receiver.childForFieldName('function')?.text ?? ''));
    if (isClient) {
      const url = urlPath(a[0]);
      if (url) return { http: { method: op === 'del' ? 'DELETE' : op.toUpperCase(), ...url } };
    }
  }
  if (op === 'request' && CLIENT_NAME.test(rname)) {
    const url = urlPath(optionValue(a[0], 'url'));
    if (url) return { http: { method: optionMethod(a[0]) ?? 'GET', ...url } };
  }

  // NestJS ClientProxy
  if ((op === 'send' || op === 'emit') && /client|proxy|bus|broker/i.test(rname)) {
    const channel = stringLiteralValue(a[0]) ?? patternObject(a[0]);
    if (channel) return { message: { channel, kinds: op === 'send' ? ['MESSAGE'] : ['EVENT'] } };
  }
  // kafkajs: producer.send({ topic: 'orders', messages })
  if (op === 'send' && /producer/i.test(rname)) {
    const topic = stringLiteralValue(optionValue(a[0], 'topic'));
    if (topic) return { message: { channel: topic, kinds: ['KAFKA'] } };
  }
  // BullMQ / Bull: queue.add('job', data) với queue = new Queue('emails')
  if (op === 'add' || op === 'addBulk') {
    const queue = queueOf(receiver.type === 'member_expression' && receiver.childForFieldName('object')?.type === 'this' ? `this.${rname}` : receiver.text);
    if (queue) return { message: { channel: queue, kinds: ['QUEUE'] } };
  }
  // amqplib
  if (op === 'sendToQueue') {
    const q = stringLiteralValue(a[0]);
    if (q) return { message: { channel: q, kinds: ['QUEUE'] } };
  }
  // Google Pub/Sub: pubsub.topic('x').publishMessage(...)
  if ((op === 'publishMessage' || op === 'publish' || op === 'publishJSON') && receiver.type === 'call_expression') {
    const inner = receiver.childForFieldName('function');
    if (inner?.type === 'member_expression' && inner.childForFieldName('property')?.text === 'topic') {
      const topic = stringLiteralValue(args(receiver)[0]);
      if (topic) return { message: { channel: topic, kinds: ['PUBSUB'] } };
    }
  }
  return undefined;
}

/** NestJS message pattern dạng object `{ cmd: 'sum' }` -> chuỗi `{ cmd: 'sum' }` chuẩn hoá. */
function patternObject(node: SyntaxNode | undefined): string | undefined {
  const obj = strip(node);
  if (obj?.type !== 'object') return undefined;
  return obj.text.replace(/\s+/g, ' ');
}

/** `new SendMessageCommand({ QueueUrl: '...' })`, `new PublishCommand({ TopicArn: '...' })` với giá trị literal. */
export function outboundOfNew(node: SyntaxNode): Out | undefined {
  const ctor = node.childForFieldName('constructor')?.text ?? '';
  const a = args(node);
  if (ctor === 'SendMessageCommand' || ctor === 'SendMessageBatchCommand') {
    const name = awsName(stringLiteralValue(optionValue(a[0], 'QueueUrl')));
    return name ? { message: { channel: name, kinds: ['SQS'] } } : undefined;
  }
  if (ctor === 'PublishCommand' || ctor === 'PublishBatchCommand') {
    const name = awsName(stringLiteralValue(optionValue(a[0], 'TopicArn')));
    return name ? { message: { channel: name, kinds: ['SNS'] } } : undefined;
  }
  return undefined;
}

/** `new Queue('emails')` (BullMQ/Bull) -> 'emails'. */
export function queueNameOfNew(value: SyntaxNode | null | undefined): string | undefined {
  const v = strip(value);
  if (v?.type !== 'new_expression') return undefined;
  const ctor = v.childForFieldName('constructor')?.text;
  if (ctor !== 'Queue' && ctor !== 'Bull') return undefined;
  return stringLiteralValue(args(v)[0]);
}
