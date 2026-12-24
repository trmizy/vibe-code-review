// Vẽ icon bằng code, không cần thư viện ngoài: 128x128 cho extension (packages/extension/media/icon.png)
// và 512x512 cho plugin Claude Code (plugins/codemap/.claude-plugin/icon.png).
// Chạy lại khi muốn đổi màu hay bố cục: node scripts/make-icon.mjs
import { Buffer } from 'node:buffer';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUTPUTS = [
  [128, join(root, 'packages', 'extension', 'media', 'icon.png')],
  [512, join(root, 'plugins', 'codemap', '.claude-plugin', 'icon.png')],
];
const UNIT = 128; // toạ độ các hình bên dưới tính trên khung 128

const hex = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
const len = (x, y) => Math.hypot(x, y);

// Khoảng cách có dấu (âm = bên trong) tới từng hình.
const circle = (cx, cy, r) => (x, y) => len(x - cx, y - cy) - r;
const segment = (ax, ay, bx, by, w) => (x, y) => {
  const px = x - ax, py = y - ay, dx = bx - ax, dy = by - ay;
  const t = Math.max(0, Math.min(1, (px * dx + py * dy) / (dx * dx + dy * dy)));
  return len(px - dx * t, py - dy * t) - w / 2;
};
const roundedBox = (cx, cy, half, r) => (x, y) => {
  const qx = Math.abs(x - cx) - half + r, qy = Math.abs(y - cy) - half + r;
  return len(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
};
// Ghim bản đồ: đầu tròn bán kính r1 tại (cx, cy), nhọn dần xuống mũi tại (cx, cy + h).
const pin = (cx, cy, r1, r2, h) => (x, y) => {
  const px = Math.abs(x - cx), py = y - cy;
  const b = (r1 - r2) / h, a = Math.sqrt(1 - b * b);
  const k = -b * px + a * py;
  if (k < 0) return len(px, py) - r1;
  if (k > a * h) return len(px, py - h) - r2;
  return a * px + b * py - r1;
};

const nodes = [
  [30, 46],
  [36, 96],
  [70, 80],
  [100, 102],
];
const pinTip = [90, 66];
const edges = [
  [nodes[0], nodes[2]],
  [nodes[1], nodes[2]],
  [nodes[2], nodes[3]],
  [nodes[0], nodes[1]],
  [nodes[2], pinTip],
];

const bg = roundedBox(64, 64, 64, 26);
const layers = [
  ...edges.map(([a, b]) => ({ shape: segment(a[0], a[1], b[0], b[1], 5), color: hex('#6f9ccc') })),
  ...nodes.map(([x, y]) => ({ shape: circle(x, y, 10.5), color: hex('#0f1d30') })),
  ...nodes.map(([x, y]) => ({ shape: circle(x, y, 8), color: hex('#38d6b4') })),
  { shape: pin(90, 34, 21, 2.5, 34), color: hex('#0f1d30') },
  { shape: pin(90, 34, 18, 1.2, 32), color: hex('#ff8a3d') },
  { shape: circle(90, 34, 7), color: hex('#fff4ea') },
];
const top = hex('#173554');
const bottom = hex('#0c1726');

const SS = 4; // siêu lấy mẫu để viền mịn

function render(SIZE) {
  const k = UNIT / SIZE;
  const rgba = Buffer.alloc(SIZE * SIZE * 4);
  for (let py = 0; py < SIZE; py++) {
    for (let px = 0; px < SIZE; px++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const x = (px + (sx + 0.5) / SS) * k, y = (py + (sy + 0.5) / SS) * k;
          if (bg(x, y) > 0) continue;
          const t = y / UNIT;
          let c = top.map((v, i) => v + (bottom[i] - v) * t);
          for (const l of layers) if (l.shape(x, y) <= 0) c = l.color;
          r += c[0]; g += c[1]; b += c[2]; a += 1;
        }
      }
      const o = (py * SIZE + px) * 4;
      if (a > 0) {
        rgba[o] = Math.round(r / a);
        rgba[o + 1] = Math.round(g / a);
        rgba[o + 2] = Math.round(b / a);
      }
      rgba[o + 3] = Math.round((a / (SS * SS)) * 255);
    }
  }
  return rgba;
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(body));
  return Buffer.concat([lenBuf, body, crcBuf]);
};

function png(SIZE, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(SIZE, 0);
  ihdr.writeUInt32BE(SIZE, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(SIZE * (SIZE * 4 + 1));
  for (let y = 0; y < SIZE; y++) rgba.copy(raw, y * (SIZE * 4 + 1) + 1, y * SIZE * 4, (y + 1) * SIZE * 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

for (const [size, out] of OUTPUTS) {
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, png(size, render(size)));
  console.log(`ghi ${out}`);
}
