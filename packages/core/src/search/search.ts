import type { CodeEdge, CodeNode, NodeKind } from '../model.js';
import builtinDictionary from './dictionary.vi.json';

/**
 * Tìm kiếm trên bản đồ. Chạy trong webview, không cần Node.
 *
 * Thứ hạng (cao xuống thấp): khớp chính xác tên > tên bắt đầu bằng > tên chứa > đường dẫn > doc > nội dung code.
 * Code test bị trừ điểm để xếp sau code thường cùng mức. Tên được tách camelCase / snake_case.
 * Tiếng Việt có dấu hay không dấu đều được; cụm tiếng Việt được dịch qua từ điển.
 */

export type SearchFilter = 'all' | 'api' | 'table' | 'function' | 'popular';
export type MatchKind = 'exact' | 'prefix' | 'contains' | 'path' | 'doc' | 'code';

export interface SearchResult {
  id: string;
  node: CodeNode;
  score: number;
  match: MatchKind;
  /** Từ đã khớp (có thể là bản dịch từ từ điển). */
  term: string;
  /** Route gộp với hàm xử lý của nó: id hàm xử lý. */
  handlerId?: string;
  /** Số chỗ dùng (cạnh đi vào, trừ import). */
  usage: number;
}

export type Dictionary = Readonly<Record<string, readonly string[]>>;

export interface SearchOptions {
  filter?: SearchFilter;
  limit?: number;
}

export interface SearchIndexOptions {
  /** Từ khóa trong thân mỗi node (id -> các từ cách nhau bởi dấu cách), để khớp nội dung code. */
  terms?: Readonly<Record<string, string>>;
  /** Mục từ điển riêng của người dùng, ghi đè/thêm vào từ điển có sẵn. */
  dictionary?: Dictionary;
}

const SCORE: Record<MatchKind, number> = { exact: 100, prefix: 80, contains: 60, path: 40, doc: 25, code: 10 };
/** Trừ điểm cho bản dịch so với từ người dùng gõ. */
const TRANSLATION_PENALTY = 3;
/** Trừ điểm cho code test: khớp chính xác ở test (55) vẫn trên khớp đường dẫn ở code thường (40). */
const TEST_PENALTY = 45;
/** Thư mục ít khi là thứ cần tìm: xếp sau hàm cùng mức. */
const FOLDER_PENALTY = 8;
/** Khớp cả từ trong tên (ví dụ "order" trong createOrder) cao hơn khớp một phần từ. */
const WORD_BONUS = 8;

/** Từ chỉ loại node: "bảng sản phẩm" = bảng có tên khớp "sản phẩm". */
const KIND_HINTS: Record<string, readonly NodeKind[]> = {
  bang: ['table'],
  table: ['table'],
  api: ['route'],
  endpoint: ['route'],
  route: ['route'],
  ham: ['function', 'method'],
  function: ['function', 'method'],
};

/**
 * Từ đệm (đã bỏ dấu) trong câu mô tả, không mang nghĩa để tìm: "giới hạn *số* câu hỏi AI *mỗi* ngày".
 * Chỉ bỏ khi câu có nhiều từ và từ đó không nằm trong một cụm của từ điển (cụm được khớp trước).
 */
const FILLER_WORDS = new Set([
  'cac', 'nhung', 'cua', 'cho', 'va', 'voi', 'khi', 'de', 'duoc', 'theo', 'trong', 'mot', 'la', 'thi', 'ma', 'nay',
  'so', 'moi', 'cai', 'viec', 'phan', 'nao', 'gi', 'o', 'tai', 'ra', 'vao', 'bi', 'da', 'dang', 'se', 'hay', 'hoac',
  'tu', 'den', 've', 'nhu',
  'the', 'a', 'an', 'of', 'for', 'to', 'in', 'on', 'and', 'or', 'by', 'with', 'per',
]);

/** Câu từ bao nhiêu khái niệm trở lên thì cho phép khớp một phần (câu mô tả dài). */
const PARTIAL_MIN_CONCEPTS = 3;
/** Trừ điểm cho mỗi khái niệm không khớp, để kết quả khớp đủ luôn đứng trên. */
const MISSING_PENALTY = 15;

const KIND_RANK: Record<NodeKind, number> = { route: 0, function: 1, method: 1, class: 2, table: 3, file: 4, folder: 5 };

/** Bỏ dấu tiếng Việt và viết thường. */
export function foldVietnamese(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase();
}

/** Tách tên thành từ: camelCase, PascalCase, snake_case, kebab, dấu chấm, đường dẫn. */
export function splitWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9\u00C0-\u1EF9]+/)
    .filter(Boolean)
    .map(foldVietnamese);
}

interface Entry {
  node: CodeNode;
  /** Tên đã bỏ dấu, viết thường, bỏ ký tự ngăn cách (createOrder -> createorder). */
  compact: string;
  /** qualifiedName dạng compact, để "OrderService.create" khớp chính xác. */
  qualified: string;
  words: string[];
  path: string;
  doc: string;
  code: string;
  usage: number;
  handlerId?: string;
  /** Các route mà node này là hàm xử lý. */
  routeIds?: string[];
}

interface Concept {
  /** Từ người dùng gõ (đã bỏ dấu). */
  original: string;
  alternatives: { term: string; translated: boolean }[];
}

function compactOf(text: string): string {
  return foldVietnamese(text).replace(/[^a-z0-9]+/g, '');
}

function normalizeDictionary(...dicts: (Dictionary | undefined)[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const dict of dicts) {
    if (!dict) continue;
    for (const [key, values] of Object.entries(dict)) {
      if (key.startsWith('$') || !Array.isArray(values)) continue;
      const k = foldVietnamese(key).trim().replace(/\s+/g, ' ');
      if (!k) continue;
      const clean = values.filter((v): v is string => typeof v === 'string' && v.trim() !== '').map((v) => compactOf(v));
      out.set(k, [...new Set([...(out.get(k) ?? []), ...clean])]);
    }
  }
  return out;
}

export class SearchIndex {
  private readonly entries: Entry[] = [];
  private readonly dictionary: Map<string, string[]>;
  private readonly maxPhraseWords: number;

  constructor(nodes: readonly CodeNode[], edges: readonly CodeEdge[], options: SearchIndexOptions = {}) {
    this.dictionary = normalizeDictionary(builtinDictionary as unknown as Dictionary, options.dictionary);
    this.maxPhraseWords = Math.max(1, ...[...this.dictionary.keys()].map((k) => k.split(' ').length));
    const usage = new Map<string, number>();
    const handlerOf = new Map<string, string>();
    const routesOf = new Map<string, string[]>();
    for (const e of edges) {
      if (e.kind === 'imports') continue;
      if (e.kind === 'handles') {
        if (!handlerOf.has(e.from)) handlerOf.set(e.from, e.to);
        const list = routesOf.get(e.to) ?? [];
        if (!list.includes(e.from)) list.push(e.from);
        routesOf.set(e.to, list);
        continue;
      }
      usage.set(e.to, (usage.get(e.to) ?? 0) + 1);
    }
    for (const node of nodes) {
      const handlerId = handlerOf.get(node.id);
      const routeIds = routesOf.get(node.id);
      this.entries.push({
        node,
        compact: compactOf(node.name),
        qualified: compactOf(node.qualifiedName),
        words: splitWords(node.kind === 'route' ? node.qualifiedName : node.name),
        path: foldVietnamese(node.file),
        doc: node.doc ? foldVietnamese(node.doc) : '',
        code: options.terms?.[node.id] ? ` ${foldVietnamese(options.terms[node.id] ?? '')} ` : '',
        usage: usage.get(node.id) ?? 0,
        ...(handlerId ? { handlerId } : {}),
        ...(routeIds ? { routeIds } : {}),
      });
    }
  }

  /** Tách truy vấn thành các khái niệm; cụm có trong từ điển được dịch (ưu tiên cụm dài nhất). */
  concepts(query: string): Concept[] {
    const words = foldVietnamese(query)
      .split(/[^a-z0-9]+/)
      .filter(Boolean);
    const out: Concept[] = [];
    let i = 0;
    while (i < words.length) {
      let matched = false;
      for (let len = Math.min(this.maxPhraseWords, words.length - i); len >= 1; len--) {
        const phrase = words.slice(i, i + len).join(' ');
        const translations = this.dictionary.get(phrase);
        if (!translations) continue;
        const original = phrase.replace(/ /g, '');
        out.push({
          original,
          alternatives: [{ term: original, translated: false }, ...translations.filter((t) => t !== original).map((term) => ({ term, translated: true }))],
        });
        i += len;
        matched = true;
        break;
      }
      if (!matched) {
        const w = words[i] ?? '';
        out.push({ original: w, alternatives: [{ term: w, translated: false }] });
        i++;
      }
    }
    if (out.length <= 1) return out;
    const meaningful = out.filter((c) => c.alternatives.length > 1 || !FILLER_WORDS.has(c.original));
    return meaningful.length > 0 ? meaningful : out;
  }

  search(query: string, options: SearchOptions = {}): SearchResult[] {
    const filter = options.filter ?? 'all';
    const limit = options.limit ?? 50;
    const concepts = this.concepts(query);
    const whole = compactOf(query);
    const sentence = /\S\s+\S/.test(query);
    const results: SearchResult[] = [];
    const mergeHandlers = filter !== 'function';
    for (const entry of this.entries) {
      // Hàm xử lý vẫn được chấm điểm khi lọc API, vì nó sẽ được gộp vào route.
      if (!passes(entry.node, filter) && !(mergeHandlers && entry.routeIds)) continue;
      let best: { score: number; match: MatchKind; term: string } | undefined;
      if (concepts.length === 0) {
        // Không gõ gì: chỉ có ý nghĩa với bộ lọc (ví dụ "Dùng nhiều nhất").
        if (filter === 'all') continue;
        best = { score: 0, match: 'contains', term: '' };
      } else {
        // Cả truy vấn như một tên (ví dụ "create order" -> createorder).
        if (whole.length > 0) best = scoreTerm(entry, whole, false);
        if (concepts.length > 1) {
          let sum = 0;
          let weakest: { score: number; match: MatchKind; term: string } | undefined;
          let counted = 0;
          let missing = 0;
          // Câu mô tả dài (gõ có dấu cách, không phải một tên như test_calculate_total): cho phép thiếu,
          // miễn khớp được quá nửa số khái niệm (và ít nhất 2).
          const allowMissing = sentence && concepts.length >= PARTIAL_MIN_CONCEPTS;
          for (const c of concepts) {
            const hint = KIND_HINTS[c.original];
            if (hint?.includes(entry.node.kind)) continue;
            counted++;
            let top: { score: number; match: MatchKind; term: string } | undefined;
            for (const alt of c.alternatives) {
              const s = scoreTerm(entry, alt.term, alt.translated);
              if (s && (!top || s.score > top.score)) top = s;
            }
            if (!top) {
              missing++;
              if (!allowMissing) break;
              continue;
            }
            sum += top.score;
            if (!weakest || top.score < weakest.score) weakest = top;
          }
          const matched = counted - missing;
          const enough = missing === 0 || (allowMissing && matched >= 2 && matched * 2 > counted);
          if (enough && sum > 0 && weakest && matched > 0) {
            // Nhiều từ: trung bình cộng với từ khớp yếu nhất (từ yếu kéo điểm xuống); thiếu khái niệm nào trừ điểm khái niệm đó.
            const score = (sum / matched + weakest.score) / 2 - 1 - missing * MISSING_PENALTY;
            const combined = { score, match: weakest.match, term: concepts.map((c) => c.original).join(' ') };
            if (!best || combined.score > best.score) best = combined;
          }
        } else {
          for (const alt of concepts[0]?.alternatives ?? []) {
            const s = scoreTerm(entry, alt.term, alt.translated);
            if (s && (!best || s.score > best.score)) best = s;
          }
        }
      }
      if (!best) continue;
      const score = best.score - (entry.node.isTest ? TEST_PENALTY : 0) - (entry.node.kind === 'folder' ? FOLDER_PENALTY : 0);
      results.push({
        id: entry.node.id,
        node: entry.node,
        score,
        match: best.match,
        term: best.term,
        usage: entry.usage,
        ...(entry.handlerId ? { handlerId: entry.handlerId } : {}),
      });
    }
    const merged = (mergeHandlers ? mergeRoutes(results, this.entries) : results).filter((r) => passes(r.node, filter));
    merged.sort(filter === 'popular' ? comparePopular : compareResults);
    return merged.slice(0, limit);
  }
}

function passes(node: CodeNode, filter: SearchFilter): boolean {
  switch (filter) {
    case 'api':
      return node.kind === 'route';
    case 'table':
      return node.kind === 'table';
    case 'function':
      return node.kind === 'function' || node.kind === 'method' || node.kind === 'class';
    case 'popular':
      return node.kind !== 'folder' && node.kind !== 'file';
    default:
      return true;
  }
}

function scoreTerm(entry: Entry, term: string, translated: boolean): { score: number; match: MatchKind; term: string } | undefined {
  if (!term) return undefined;
  const penalty = translated ? TRANSLATION_PENALTY : 0;
  const hit = (match: MatchKind, bonus = 0) => ({ score: SCORE[match] + bonus - penalty, match, term });
  if (entry.compact === term || entry.qualified === term) return hit('exact');
  // Số nhiều/số ít: "order" ~ "orders", "category" ~ "categories".
  if (sameWordForm(entry.compact, term)) return hit('exact', -5);
  if (entry.compact.startsWith(term)) return hit('prefix', entry.words[0] === term ? WORD_BONUS / 2 : 0);
  if (entry.compact.includes(term) || entry.qualified.includes(term)) {
    const wholeWord = entry.words.includes(term);
    const wordPrefix = !wholeWord && entry.words.some((w) => w.startsWith(term));
    // Từ quá ngắn ("ai", "id") chỉ tính khi đứng đầu một từ: "ai" không được khớp vào giữa "daily".
    if (term.length <= 2 && !wholeWord && !wordPrefix) return undefined;
    return hit('contains', wholeWord ? WORD_BONUS : wordPrefix ? WORD_BONUS / 2 : 0);
  }
  // Đường dẫn: nhóm theo từ để "order" khớp orders/, order_service.py...
  if (term.length >= 2 && entry.path.includes(term)) return hit('path');
  if (term.length >= 3 && entry.doc.includes(term)) return hit('doc');
  if (term.length >= 3 && entry.code.includes(term)) return hit('code');
  return undefined;
}

/** API và hàm xử lý của nó là một kết quả: hàm xử lý được thay bằng route, lấy điểm cao hơn của hai bên. */
function mergeRoutes(results: SearchResult[], entries: readonly Entry[]): SearchResult[] {
  const byId = new Map(results.map((r) => [r.id, r]));
  const entryById = new Map(entries.map((e) => [e.node.id, e]));
  const out: SearchResult[] = results.filter((r) => !entryById.get(r.id)?.routeIds);
  for (const r of results) {
    const routeIds = entryById.get(r.id)?.routeIds;
    if (!routeIds) continue;
    for (const routeId of routeIds) {
      const route = byId.get(routeId);
      if (route) {
        if (r.score > route.score) Object.assign(route, { score: r.score, match: r.match, term: r.term });
        continue;
      }
      const routeEntry = entryById.get(routeId);
      if (!routeEntry) continue;
      const created: SearchResult = { ...r, id: routeId, node: routeEntry.node, usage: routeEntry.usage, handlerId: r.id };
      byId.set(routeId, created);
      out.push(created);
    }
  }
  return out;
}

function sameWordForm(a: string, b: string): boolean {
  if (a.length < 3 || b.length < 3) return false;
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  if (long === `${short}s` || long === `${short}es`) return true;
  return short.endsWith('y') && long === `${short.slice(0, -1)}ies`;
}

function compareResults(a: SearchResult, b: SearchResult): number {
  return (
    b.score - a.score ||
    KIND_RANK[a.node.kind] - KIND_RANK[b.node.kind] ||
    b.usage - a.usage ||
    a.node.qualifiedName.length - b.node.qualifiedName.length ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

function comparePopular(a: SearchResult, b: SearchResult): number {
  return b.usage - a.usage || compareResults(a, b);
}
