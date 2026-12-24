/**
 * Route suy ra từ đường dẫn file (framework định tuyến theo thư mục):
 *   Next.js pages/api, Next.js app router (route.ts), SvelteKit (+server.ts), Nuxt/Nitro (server/api, server/routes),
 *   Vercel Functions (api/ ở gốc repo), Netlify Functions (netlify/functions).
 * Chỉ trả về quy tắc; walker của ngôn ngữ tìm export tương ứng trong file.
 */

export const HTTP_EXPORTS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;

export type FileRoute =
  /** Một handler là export default (hoặc export tên `handler`), nhận mọi method trừ khi tên file ghi method. */
  | { style: 'default'; path: string; verb: string; alsoNamed?: string }
  /** Mỗi method là một export tên GET, POST... */
  | { style: 'named'; path: string };

const SCRIPT = String.raw`\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts)$`;

/** `[id]` -> `:id`, `[...slug]`/`[[...slug]]` -> `*slug`, bỏ `(group)`, `@slot`, `index`. */
function segments(parts: string[]): string[] {
  const out: string[] = [];
  for (const raw of parts) {
    if (!raw || raw === 'index') continue;
    if (/^\(.*\)$/.test(raw) || raw.startsWith('@')) continue;
    const catchAll = /^\[\[?\.\.\.(.+?)\]?\]$/.exec(raw);
    if (catchAll) {
      out.push(`*${catchAll[1]}`);
      continue;
    }
    out.push(raw.replace(/\[([^\]]+)\]/g, ':$1'));
  }
  return out;
}

function toPath(parts: string[]): string {
  return `/${segments(parts).join('/')}`;
}

export function fileRouteOf(file: string): FileRoute | undefined {
  const f = file.replace(/\\/g, '/');
  if (!new RegExp(SCRIPT).test(f) || /\.d\.ts$/.test(f)) return undefined;

  // Next.js app router: app/**/route.ts
  let m = new RegExp(String.raw`(?:^|/)(?:src/)?app/((?:.+/)?)route${SCRIPT}`).exec(f);
  if (m) return { style: 'named', path: toPath((m[1] ?? '').split('/')) };

  // SvelteKit: src/routes/**/+server.ts
  m = new RegExp(String.raw`(?:^|/)src/routes/((?:.+/)?)\+server${SCRIPT}`).exec(f);
  if (m) return { style: 'named', path: toPath((m[1] ?? '').split('/')) };

  // Next.js pages router: pages/api/**
  m = new RegExp(String.raw`(?:^|/)(?:src/)?pages/(api/.+?)${SCRIPT}`).exec(f);
  if (m) return { style: 'default', path: toPath((m[1] ?? '').split('/')), verb: 'ANY' };

  // Nuxt/Nitro: server/api/** (tiền tố /api) và server/routes/**; `x.get.ts` -> GET.
  m = new RegExp(String.raw`(?:^|/)server/(api|routes)/(.+?)${SCRIPT}`).exec(f);
  if (m) {
    const parts = (m[2] ?? '').split('/');
    const last = parts.pop() ?? '';
    const verbMatch = /^(.*)\.(get|post|put|patch|delete|head|options)$/i.exec(last);
    parts.push(verbMatch ? (verbMatch[1] ?? '') : last);
    const prefix = m[1] === 'api' ? ['api'] : [];
    return { style: 'default', path: toPath([...prefix, ...parts]), verb: verbMatch ? (verbMatch[2] ?? 'ANY').toUpperCase() : 'ANY' };
  }

  // Netlify Functions: netlify/functions/<tên>.ts hoặc netlify/functions/<tên>/index.ts
  m = new RegExp(String.raw`(?:^|/)netlify/functions/([^/]+?)(?:/index)?${SCRIPT}`).exec(f);
  if (m) return { style: 'default', path: `/.netlify/functions/${m[1] ?? ''}`, verb: 'ANY', alsoNamed: 'handler' };

  // Vercel Functions: api/** ở gốc repo (không lấy src/api/ vì thường là code client).
  m = new RegExp(String.raw`^api/(.+?)${SCRIPT}`).exec(f);
  if (m) return { style: 'default', path: toPath(['api', ...(m[1] ?? '').split('/')]), verb: 'ANY' };

  return undefined;
}
