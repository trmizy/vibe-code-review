// Trang đo hiệu năng bản đồ: giả lập acquireVsCodeApi, nạp đồ thị tổng hợp rồi đo thời gian vẽ thật.
import { syntheticGraph } from '@codemap/core';

interface Api {
  map: { render(): { drawn: number; ms: number }; fit(animate?: boolean): void; zoomAt(x: number, y: number, factor: number): void; flyTo(id: string): void };
  handle(m: unknown): void;
}

const params = new URLSearchParams(location.search);
const count = Number(params.get('n') ?? 5000);
const { nodes, edges } = syntheticGraph(count, 7);
(window as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => ({
  postMessage: (m: { type: string; requestId?: number; id?: string; action?: string }) => {
    if (m.type === 'extract') {
      // Trả lời giả để xem giao diện hộp trích xuất (dữ liệu thật do extension tạo).
      const reply =
        m.action === 'preview'
          ? {
              type: 'extractPreview',
              requestId: m.requestId,
              id: m.id,
              lines: 42,
              estimatedTokens: 1530,
              files: ['src/a.ts', 'src/b.ts'],
              secrets: [{ file: 'src/a.ts', line: 12, kind: 'API key (sk-...)' }],
              missing: [],
              truncated: false,
              preview: '# Trích xuất: ' + String(m.id) + '\n\n- Vị trí: `src/a.ts:10-20`\n\n## Code\n\n### src/a.ts (dòng 10-20)\n\n```ts\nexport function demo() {\n  return 1;\n}\n```\n',
              previewTruncated: false,
            }
          : { type: 'extractDone', requestId: m.requestId, ok: true, text: 'Đã sao chép (giả lập).' };
      setTimeout(() => window.postMessage(reply, '*'), 20);
      return;
    }
    if (m.type === 'ready') {
      const t0 = performance.now();
      window.postMessage({ type: 'graph', nodes, edges, stats: { files: 0, skipped: 0, problems: 0, durationMs: 0 } }, '*');
      setTimeout(() => void run(t0), 50);
    }
  },
});

function stats(xs: number[]): string {
  const s = [...xs].sort((a, b) => a - b);
  const pick = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))]?.toFixed(2);
  return `median ${pick(0.5)} ms, p95 ${pick(0.95)} ms, max ${s[s.length - 1]?.toFixed(2)} ms`;
}

async function run(t0: number): Promise<void> {
  const api = (window as unknown as { __codemap: Api }).__codemap;
  const loadMs = performance.now() - t0;
  const canvas = document.querySelector('canvas') as HTMLCanvasElement;
  const r = canvas.getBoundingClientRect();
  const results: Record<string, string> = {};
  const measure = (name: string, step: (i: number) => void, frames = 60) => {
    const times: number[] = [];
    let drawn = 0;
    for (let i = 0; i < frames; i++) {
      step(i);
      const f = api.map.render();
      times.push(f.ms);
      drawn = Math.max(drawn, f.drawn);
    }
    results[name] = `${stats(times)} (tối đa ${drawn} ô)`;
  };
  api.map.fit(false);
  measure('toàn cảnh', () => undefined);
  measure('zoom vào dần', () => api.map.zoomAt(r.width / 2, r.height / 2, 1.08), 80);
  measure('zoom ra dần', () => api.map.zoomAt(r.width / 2, r.height / 2, 1 / 1.08), 80);
  api.map.fit(false);
  for (let i = 0; i < 25; i++) api.map.zoomAt(r.width * 0.3, r.height * 0.4, 1.1);
  measure('zoom sâu, pan', (i) => api.map.zoomAt(r.width / 2 + (i % 2 ? 5 : -5), r.height / 2, 1));
  // khung hình thật của trình duyệt (rAF) khi đang zoom liên tục
  api.map.fit(false);
  const gaps: number[] = [];
  let last = performance.now();
  await new Promise<void>((done) => {
    let i = 0;
    const tick = () => {
      const now = performance.now();
      gaps.push(now - last);
      last = now;
      api.map.zoomAt(r.width / 2, r.height / 2, i < 60 ? 1.05 : 1 / 1.05);
      if (++i < 120) requestAnimationFrame(tick);
      else done();
    };
    requestAnimationFrame(tick);
  });
  results['khoảng cách giữa 2 khung rAF'] = stats(gaps.slice(2));
  const out = { functions: count, nodes: nodes.length, edges: edges.length, loadAndLayoutMs: Number(loadMs.toFixed(1)), ...results };
  const pre = document.createElement('pre');
  pre.id = 'bench-result';
  pre.textContent = JSON.stringify(out, null, 2);
  document.body.appendChild(pre);
  (window as unknown as { benchResult: unknown }).benchResult = out;
}


