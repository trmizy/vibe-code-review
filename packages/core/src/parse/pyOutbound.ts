import { namedChildren, stringLiteralValue } from './adapter.js';
import type { OutboundFact } from './facts.js';
import type { SyntaxNode } from './treeSitter.js';

type Out = Omit<OutboundFact, 'from' | 'line'>;

const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);
/** Receiver là HTTP client: requests, httpx, session, client (Django/DRF/FastAPI TestClient), api_client, http. */
const CLIENT_NAME = /^(requests|httpx|aiohttp|session|client|test_client|api_client|async_client|http|http_client|api)$/i;

function positional(call: SyntaxNode): SyntaxNode[] {
  const args = call.childForFieldName('arguments');
  return args ? namedChildren(args).filter((a) => a.type !== 'keyword_argument' && a.type !== 'comment') : [];
}

function keyword(call: SyntaxNode, name: string): SyntaxNode | undefined {
  const args = call.childForFieldName('arguments');
  for (const a of args ? namedChildren(args) : []) {
    if (a.type === 'keyword_argument' && a.childForFieldName('name')?.text === name) return a.childForFieldName('value') ?? undefined;
  }
  return undefined;
}

function stripHost(path: string): string {
  return path.replace(/^[a-z][\w+.-]*:\/\/[^/]*/i, '');
}

/** 'x', f"/orders/{id}", f"{BASE}/orders", BASE + '/orders' -> đường dẫn; nội suy thành `:p`. */
export function pyUrlPath(node: SyntaxNode | null | undefined): { path: string; prefixUnknown: boolean } | undefined {
  if (!node) return undefined;
  let text: string | undefined;
  let prefixUnknown = false;
  if (node.type === 'string') {
    const m = /^([rRuUbBfF]{0,2})("""|'''|"|')([\s\S]*)\2$/.exec(node.text);
    if (!m) return undefined;
    text = m[3] ?? '';
    if (/f/i.test(m[1] ?? '')) {
      prefixUnknown = text.startsWith('{');
      text = text.replace(/^\{[^}]*\}/, '').replace(/\{[^}]*\}/g, ':p');
    }
  } else if (node.type === 'binary_operator' && node.childForFieldName('operator')?.text === '+') {
    const right = node.childForFieldName('right');
    const r = pyUrlPath(right);
    if (!r) return undefined;
    text = r.path;
    prefixUnknown = true;
  }
  if (text === undefined) return undefined;
  if (!prefixUnknown) text = stripHost(text);
  if (!text.startsWith('/')) return undefined;
  return { path: text, prefixUnknown };
}

function receiverName(node: SyntaxNode): string {
  if (node.type === 'attribute') return node.childForFieldName('attribute')?.text ?? '';
  return node.text;
}

/** Lời gọi ra ngoài của một call Python. */
export function pyOutboundOfCall(call: SyntaxNode): Out | undefined {
  const fn = call.childForFieldName('function');
  if (fn?.type !== 'attribute') return undefined;
  const op = fn.childForFieldName('attribute')?.text ?? '';
  const receiver = fn.childForFieldName('object');
  if (!receiver) return undefined;
  const rname = receiverName(receiver);
  const a = positional(call);

  if (HTTP_METHODS.has(op) && CLIENT_NAME.test(rname)) {
    const url = pyUrlPath(a[0] ?? keyword(call, 'url'));
    if (url) return { http: { method: op.toUpperCase(), ...url } };
  }
  if (op === 'request' && CLIENT_NAME.test(rname)) {
    const method = stringLiteralValue(a[0] ?? keyword(call, 'method'));
    const url = pyUrlPath(a[1] ?? keyword(call, 'url'));
    if (method && url) return { http: { method: method.toUpperCase(), ...url } };
  }
  // kafka-python / aiokafka: producer.send('orders', value) | send_and_wait
  if ((op === 'send' || op === 'send_and_wait') && /producer/i.test(rname)) {
    const topic = stringLiteralValue(a[0] ?? keyword(call, 'topic'));
    if (topic) return { message: { channel: topic, kinds: ['KAFKA'] } };
  }
  // confluent-kafka: producer.produce('orders', ...)
  if (op === 'produce' && /producer/i.test(rname)) {
    const topic = stringLiteralValue(a[0] ?? keyword(call, 'topic'));
    if (topic) return { message: { channel: topic, kinds: ['KAFKA'] } };
  }
  // pika: channel.basic_publish(exchange='', routing_key='jobs', body=...)
  if (op === 'basic_publish') {
    const key = stringLiteralValue(keyword(call, 'routing_key') ?? a[1]);
    if (key) return { message: { channel: key, kinds: ['QUEUE'] } };
  }
  // Google Pub/Sub: publisher.publish(topic_path('proj', 'orders'), data) -> chỉ khi tên topic literal ở tham số thứ 2 của topic_path
  if (op === 'publish' && a[0]?.type === 'call') {
    const inner = a[0].childForFieldName('function');
    if (inner?.type === 'attribute' && inner.childForFieldName('attribute')?.text === 'topic_path') {
      const topic = stringLiteralValue(positional(a[0])[1]);
      if (topic) return { message: { channel: topic, kinds: ['PUBSUB'] } };
    }
  }
  return undefined;
}

/** pika consumer: channel.basic_consume(queue='jobs', on_message_callback=handle) -> [queue, handler]. */
export function pikaConsumer(call: SyntaxNode): [string, SyntaxNode] | undefined {
  const fn = call.childForFieldName('function');
  if (fn?.type !== 'attribute' || fn.childForFieldName('attribute')?.text !== 'basic_consume') return undefined;
  const a = positional(call);
  const queue = stringLiteralValue(keyword(call, 'queue') ?? a[0]);
  const handler = keyword(call, 'on_message_callback') ?? a[1];
  return queue && handler ? [queue, handler] : undefined;
}

/** Celery: task.delay(...) / task.apply_async(...) / task.s(...): lời gọi thật tới chính task. */
export const CELERY_INVOKE = new Set(['delay', 'apply_async', 's', 'si', 'signature']);
