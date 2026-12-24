import {
  CodeGraph,
  computeLayout,
  isToWebviewMessage,
  type CodeNode,
  type GraphStats,
  type ToExtensionMessage,
  type ToWebviewMessage,
} from '@codemap/core';
import { DetailsPanel } from './details.js';
import { el } from './dom.js';
import { MapView } from './map.js';

interface VsCodeApi {
  postMessage(message: ToExtensionMessage): void;
}

declare function acquireVsCodeApi(): VsCodeApi;

const vscode = acquireVsCodeApi();
const post = (m: ToExtensionMessage): void => vscode.postMessage(m);

// ---------- khung giao diện ----------
const app = document.getElementById('app') ?? document.body;
const title = el('span', { className: 'title', text: 'CodeMap' });
const status = el('span', { className: 'status', attrs: { role: 'status', 'aria-live': 'polite' } });
const fitButton = el('button', { text: 'Xem toàn bộ', title: 'Xem toàn bộ bản đồ (phím 0)' });
const refreshButton = el('button', { text: 'Quét lại', title: 'Quét lại toàn bộ workspace' });
const toolbar = el('header', { className: 'toolbar' }, [title, status, el('span', { className: 'spacer' }), fitButton, refreshButton]);
const mapHost = el('div', { className: 'map-host' });
let graph: CodeGraph | undefined;

const details = new DetailsPanel({
  onSelect: (id) => map.flyTo(id),
  onOpen: (id) => post({ type: 'open', id }),
  onClear: () => {
    map.select(undefined);
    map.canvas.focus();
  },
});
const map = new MapView(mapHost, {
  onSelect: (id) => details.show(id ? graph?.node(id) : undefined, graph),
  onOpen: (id) => post({ type: 'open', id }),
});
app.appendChild(el('div', { className: 'layout' }, [toolbar, el('main', { className: 'body' }, [mapHost, details.root])]));
fitButton.addEventListener('click', () => map.fit());
refreshButton.addEventListener('click', () => post({ type: 'refresh' }));

function setStatus(text: string): void {
  status.textContent = text;
}

function describe(stats: GraphStats, nodes: CodeNode[]): string {
  const fns = nodes.filter((n) => n.kind === 'function' || n.kind === 'method').length;
  const routes = nodes.filter((n) => n.kind === 'route').length;
  const tables = nodes.filter((n) => n.kind === 'table').length;
  const problems = stats.problems ? ` · ${stats.problems} file lỗi cú pháp` : '';
  return `${stats.files} file · ${fns} hàm · ${routes} API · ${tables} bảng · ${Math.round(stats.durationMs)} ms${problems}`;
}

let pendingReveal: string | undefined;

function handle(message: ToWebviewMessage): void {
  switch (message.type) {
    case 'init':
      title.textContent = message.workspaceName ? `CodeMap · ${message.workspaceName}` : 'CodeMap (chưa mở workspace nào)';
      break;
    case 'status':
      setStatus(message.text);
      break;
    case 'graph': {
      const hadGraph = graph !== undefined;
      graph = new CodeGraph(message.nodes, message.edges);
      // Layout theo tỉ lệ khung nhìn để không thừa chỗ hai bên (giới hạn để màn hình rất hẹp vẫn đọc được).
      const box = mapHost.getBoundingClientRect();
      const aspect = box.width > 0 && box.height > 0 ? Math.min(3, Math.max(0.6, box.width / box.height)) : 1.6;
      map.setData(computeLayout(message.nodes, { width: 1600, height: Math.round(1600 / aspect) }), graph, hadGraph);
      setStatus(describe(message.stats, message.nodes));
      const selected = map.selection;
      details.show(selected ? graph.node(selected) : undefined, graph);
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
(window as unknown as { __codemap: unknown }).__codemap = { map, handle };

post({ type: 'ready' });
