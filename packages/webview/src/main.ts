import './lang.js';
import {
  CodeGraph,
  L,
  plural,
  SearchIndex,
  computeLayout,
  isToWebviewMessage,
  type CodeNode,
  type GraphStats,
  type ToExtensionMessage,
  SelectionHistory,
  type ChangesPayload,
  type ToWebviewMessage,
} from '@codemap/core';
import { AnalysisView } from './analysis.js';
import { DetailsPanel } from './details.js';
import { ExtractDialog } from './extract.js';
import { el, icon, type IconName } from './dom.js';
import { MapView } from './map.js';
import { SearchBox } from './search.js';

interface VsCodeApi {
  postMessage(message: ToExtensionMessage): void;
}

declare function acquireVsCodeApi(): VsCodeApi;

const vscode = acquireVsCodeApi();
const post = (m: ToExtensionMessage): void => vscode.postMessage(m);

// Unexpected errors go to the extension, which sends a report only if the user agrees (codemap.errorReports).
let errorsPosted = 0;
function postError(e: unknown): void {
  if (errorsPosted++ >= 3) return;
  const err = e instanceof Error ? e : new Error(String(e));
  post({ type: 'clientError', name: String(err.name).slice(0, 200), message: String(err.message).slice(0, 4000), stack: String(err.stack ?? '').slice(0, 8000) });
}
window.addEventListener('error', (ev: ErrorEvent) => postError((ev.error as unknown) ?? ev.message));
window.addEventListener('unhandledrejection', (ev: PromiseRejectionEvent) => postError(ev.reason as unknown));

// ---------- khung giao diện ----------
const app = document.getElementById('app') ?? document.body;
const title = el('span', { className: 'title', text: 'CodeMap' });
const status = el('span', { className: 'status', attrs: { role: 'status', 'aria-live': 'polite' } });
const refreshButton = el('button', { text: L('Quét lại', 'Rescan'), title: L('Quét lại toàn bộ workspace', 'Rescan the whole workspace') });
const changesButton = el('button', {
  text: L('Vừa sửa', 'Recent changes'),
  title: L('So code hiện tại với commit HEAD: AI đã đụng hàm nào, API và test nào cần thử lại', 'Compare the current code with commit HEAD: which functions the AI touched, which APIs and tests to retest'),
});
const toolbar = el('header', { className: 'toolbar' }, [title, status, el('span', { className: 'spacer' }), changesButton, refreshButton]);
const mapHost = el('div', { className: 'map-host' });
let graph: CodeGraph | undefined;

// Lịch sử chọn: bấm sang ô khác (qua danh sách "Được gọi bởi", tìm kiếm, bản đồ...) vẫn quay về được.
const history = new SelectionHistory();
let current: string | undefined;
let goingBack = false;
const nodeExists = (id: string): boolean => graph?.node(id) !== undefined;
function goBack(): void {
  const id = history.back(nodeExists, current);
  if (!id) return;
  goingBack = true;
  map.flyTo(id);
  goingBack = false;
}

const details = new DetailsPanel({
  onSelect: (id) => map.flyTo(id),
  onOpen: (id) => post({ type: 'open', id }),
  onExtract: (id) => extractDialog.open(id, graph),
  onImpact: (id) => showImpact(id),
  onRouteFrom: (id) => {
    details.routeStart = graph?.node(id);
    details.show(graph?.node(id), graph);
  },
  onRouteTo: (id) => {
    const start = details.routeStart;
    details.routeStart = undefined;
    if (start && graph) applyOverlay(analysis.showRoute(graph, start.id, id), 'route');
  },
  onCancelRoute: () => {
    details.routeStart = undefined;
    details.show(map.selection ? graph?.node(map.selection) : undefined, graph);
  },
  onClear: () => {
    map.select(undefined);
    map.canvas.focus();
  },
  backTarget: () => {
    const id = history.peek(nodeExists, current);
    return id ? graph?.node(id) : undefined;
  },
  onBack: () => goBack(),
});
const map = new MapView(mapHost, {
  onSelect: (id) => {
    if (!goingBack) history.record(current, id);
    current = id;
    details.show(id ? graph?.node(id) : undefined, graph);
    updateControls();
    // Đang xem phân tích: chọn ô khác thì quay về bảng chi tiết, trừ khi đang chỉ đường.
    if (analysis.isOpen && analysisMode === 'impact' && id) closeAnalysis();
  },
  onOpen: (id) => post({ type: 'open', id }),
});

// Cụm nút zoom ở góc bản đồ: dùng được bằng chuột lẫn bàn phím, không phải nhớ phím tắt.
function mapButton(name: IconName, label: string, onClick: () => void): HTMLButtonElement {
  const b = el('button', { className: 'map-button', title: label, attrs: { 'aria-label': label } }, [icon(name)]);
  b.addEventListener('click', () => onClick());
  return b;
}
const upButton = mapButton('up', L('Lên một cấp: chọn ô cha', 'Up one level: select the parent box'), () => map.up());
const controls = el('div', { className: 'map-controls', attrs: { role: 'toolbar', 'aria-label': L('Điều khiển bản đồ', 'Map controls') } }, [
  mapButton('plus', L('Phóng to (phím +)', 'Zoom in (+ key)'), () => map.zoomBy(1.6)),
  mapButton('minus', L('Thu nhỏ (phím -)', 'Zoom out (- key)'), () => map.zoomBy(1 / 1.6)),
  el('span', { className: 'map-controls-sep', attrs: { 'aria-hidden': 'true' } }),
  mapButton('fit', L('Xem toàn bộ bản đồ (phím 0)', 'Show the whole map (0 key)'), () => map.fit()),
  upButton,
]);
mapHost.appendChild(controls);
function updateControls(): void {
  upButton.disabled = !map.selection;
}
updateControls();
const search = new SearchBox({
  onPick: (id) => map.flyTo(id),
  onExtract: (id) => extractDialog.open(id, graph),
  onEscape: () => map.canvas.focus(),
});
mapHost.appendChild(search.root);
const extractDialog = new ExtractDialog({
  request: (requestId, id, options, action, routeTo) =>
    post(routeTo ? { type: 'extractRoute', requestId, from: id, to: routeTo, options, action } : { type: 'extract', requestId, id, options, action }),
  onClose: () => undefined,
});
document.body.appendChild(extractDialog.root);

// ---------- phân tích: ảnh hưởng, chỉ đường, vừa sửa ----------
let analysisMode: 'impact' | 'route' | 'changes' | undefined;
let lastChanges: ChangesPayload | undefined;
const analysis = new AnalysisView({
  onFly: (id) => map.flyTo(id),
  onOpenAt: (file, line) => post({ type: 'openAt', file, line }),
  onExtractRoute: (from, to) => extractDialog.open(from, graph, to),
  onRefreshChanges: () => requestChanges(),
  onClose: () => closeAnalysis(),
});
function applyOverlay(overlay: ReturnType<AnalysisView['showImpact']>, mode: typeof analysisMode): void {
  analysisMode = mode;
  details.root.hidden = true;
  map.setOverlay(overlay);
}
function closeAnalysis(): void {
  analysis.close();
  analysisMode = undefined;
  map.setOverlay(undefined);
  details.root.hidden = false;
  details.show(map.selection ? graph?.node(map.selection) : undefined, graph);
}
function showImpact(id: string): void {
  if (graph) applyOverlay(analysis.showImpact(graph, id), 'impact');
}
function requestChanges(): void {
  applyOverlay(analysis.showChangesLoading(), 'changes');
  post({ type: 'changes' });
}
changesButton.addEventListener('click', () => requestChanges());

app.appendChild(el('div', { className: 'layout' }, [toolbar, el('main', { className: 'body' }, [mapHost, details.root, analysis.root])]));

// "/" hoặc Ctrl+F (Cmd+F) ở bất kỳ đâu trong bản đồ: vào ô tìm.
window.addEventListener('keydown', (ev) => {
  if (extractDialog.isOpen) return;
  const typing = ev.target instanceof HTMLInputElement || ev.target instanceof HTMLTextAreaElement;
  // E: trích xuất mục đang chọn trên bản đồ.
  if (!typing && (ev.key === 'e' || ev.key === 'E') && !ev.ctrlKey && !ev.metaKey && !ev.altKey && map.selection) {
    extractDialog.open(map.selection, graph);
    ev.preventDefault();
    return;
  }
  // I: sửa thì ảnh hưởng gì.
  if (!typing && (ev.key === 'i' || ev.key === 'I') && !ev.ctrlKey && !ev.metaKey && !ev.altKey && map.selection) {
    showImpact(map.selection);
    ev.preventDefault();
    return;
  }
  // Backspace hoặc Alt+←: quay lại ô vừa xem.
  if (!typing && ((ev.key === 'Backspace' && !ev.ctrlKey && !ev.metaKey && !ev.altKey) || (ev.altKey && ev.key === 'ArrowLeft'))) {
    goBack();
    ev.preventDefault();
    return;
  }
  if (ev.key === 'Escape' && analysis.isOpen && !typing) {
    closeAnalysis();
    ev.preventDefault();
    return;
  }
  if ((ev.key === '/' && !typing) || ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'f')) {
    search.focus();
    ev.preventDefault();
  }
});

let dictionary: Record<string, string[]> | undefined;
let lastGraph: Extract<ToWebviewMessage, { type: 'graph' }> | undefined;
function rebuildSearch(): void {
  if (!lastGraph || !graph) return;
  const options = { ...(lastGraph.terms ? { terms: lastGraph.terms } : {}), ...(dictionary ? { dictionary } : {}) };
  search.setIndex(new SearchIndex(lastGraph.nodes, lastGraph.edges, options), graph);
}
refreshButton.addEventListener('click', () => post({ type: 'refresh' }));

function setStatus(text: string): void {
  status.textContent = text;
}

function describe(stats: GraphStats, nodes: CodeNode[]): string {
  const fns = nodes.filter((n) => n.kind === 'function' || n.kind === 'method').length;
  const routes = nodes.filter((n) => n.kind === 'route').length;
  const tables = nodes.filter((n) => n.kind === 'table').length;
  const problems = stats.problems ? ` · ${stats.problems} ${L('file lỗi cú pháp', 'files with syntax errors')}` : '';
  return L(
    `${stats.files} file · ${fns} hàm · ${routes} API · ${tables} bảng · ${Math.round(stats.durationMs)} ms${problems}`,
    `${plural(stats.files, 'file')} · ${plural(fns, 'function')} · ${plural(routes, 'API')} · ${plural(tables, 'table')} · ${Math.round(stats.durationMs)} ms${problems}`,
  );
}

let pendingReveal: string | undefined;

function handle(message: ToWebviewMessage): void {
  switch (message.type) {
    case 'init':
      title.textContent = message.workspaceName ? `CodeMap · ${message.workspaceName}` : L('CodeMap (chưa mở workspace nào)', 'CodeMap (no workspace open)');
      if (JSON.stringify(message.dictionary) !== JSON.stringify(dictionary)) {
        dictionary = message.dictionary;
        rebuildSearch();
      }
      break;
    case 'focusSearch':
      search.focus();
      break;
    case 'openExtract':
      extractDialog.open(message.id, graph);
      break;
    case 'extractPreview':
      extractDialog.showPreview(message.requestId, message);
      break;
    case 'extractDone':
      extractDialog.showDone(message.ok, message.text);
      break;
    case 'showChanges':
      applyOverlay(analysis.showChangesLoading(), 'changes');
      break;
    case 'changes':
      lastChanges = message.report;
      if (graph && analysisMode === 'changes') applyOverlay(analysis.showChanges(graph, message.report), 'changes');
      break;
    case 'status':
      setStatus(message.text);
      break;
    case 'graph': {
      const hadGraph = graph !== undefined;
      graph = new CodeGraph(message.nodes, message.edges);
      lastGraph = message;
      rebuildSearch();
      // Layout theo tỉ lệ khung nhìn để không thừa chỗ hai bên (giới hạn để màn hình rất hẹp vẫn đọc được).
      const box = mapHost.getBoundingClientRect();
      const aspect = box.width > 0 && box.height > 0 ? Math.min(3, Math.max(0.6, box.width / box.height)) : 1.6;
      map.setData(computeLayout(message.nodes, { width: 1600, height: Math.round(1600 / aspect) }), graph, hadGraph);
      setStatus(describe(message.stats, message.nodes));
      const selected = map.selection;
      details.show(selected ? graph.node(selected) : undefined, graph);
      // Đồ thị đổi (vừa lưu file...): tính lại màn hình phân tích đang mở.
      if (analysisMode === 'changes') post({ type: 'changes' });
      else if (analysisMode === 'impact' && selected && graph.node(selected)) showImpact(selected);
      void lastChanges;
      if (pendingReveal) {
        map.flyTo(pendingReveal);
        pendingReveal = undefined;
      }
      break;
    }
    case 'reveal':
      if (graph?.node(message.id)) {
        map.flyTo(message.id);
        details.focus();
      } else pendingReveal = message.id;
      break;
  }
}

window.addEventListener('message', (event: MessageEvent<unknown>) => {
  if (isToWebviewMessage(event.data)) handle(event.data);
});

// Đo hiệu năng (dùng bởi trang bench, không ảnh hưởng khi chạy thật).
(window as unknown as { __codemap: unknown }).__codemap = { map, handle, search };

post({ type: 'ready' });
