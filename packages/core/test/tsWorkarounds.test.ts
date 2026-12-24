import { describe, expect, it } from 'vitest';
import { prepareTypeScriptSource } from '../src/parse/tsWorkarounds.js';
import { indexer, symbols } from './helpers.js';

describe('vá grammar TypeScript', () => {
  it('giữ nguyên độ dài và xuống dòng', () => {
    const src = 'const r = db.$queryRaw<{\n  id: number;\n}[]>`SELECT 1`;\nlet d: import("./x").T[];\n';
    const out = prepareTypeScriptSource(src);
    expect(out.length).toBe(src.length);
    expect(out.split('\n').length).toBe(src.split('\n').length);
    expect(out).toContain('`SELECT 1`');
  });

  it('không đụng import() dạng giá trị, so sánh không có generic, và chuỗi không liên quan', () => {
    const src = [
      "const a = await import('./a');",
      "const b = import('./b').then((m) => m);",
      'const c = x > `t`;',
      'const d = f(a < b, c > `u`);',
    ].join('\n');
    expect(prepareTypeScriptSource(src)).toBe(src);
  });

  it('hai dạng từng bị báo lỗi cú pháp giờ parse sạch, dòng và cạnh không đổi', async () => {
    const code = [
      "import { prisma } from './db';",
      'type Row = { id: number };',
      'export async function listRows() {',
      '  const rows = await prisma.$queryRaw<Row[]>`SELECT id FROM rows`;',
      '  return format(rows);',
      '}',
      'export function useBlocks(blocks: import("./x").AgentBlock[], m: import("./x").Map<string>) {',
      '  return format(blocks);',
      '}',
      'export function format(x: unknown) { return String(x); }',
    ].join('\n');
    const r = await symbols('src/a.ts', code);
    expect(r.problem).toBeUndefined();
    expect(r.symbols.filter((s) => s.kind === 'function')).toEqual([
      { kind: 'function', qn: 'listRows', lines: [3, 6] },
      { kind: 'function', qn: 'useBlocks', lines: [7, 9] },
      { kind: 'function', qn: 'format', lines: [10, 10] },
    ]);
    const calls = r.facts.refs.filter((f) => f.role === 'call').map((f) => `${f.from.split('#')[1]}@${f.line}`);
    expect(calls).toEqual(expect.arrayContaining(['listRows@5', 'useBlocks@8']));
  });

  it('biến tên abstract bị gán không còn làm lỗi cú pháp; abstract class vẫn nguyên', async () => {
    const code = [
      'export abstract class Base {',
      '  abstract run(): void;',
      '}',
      'export function scan(x: boolean) {',
      '  let abstract = false;',
      '  if (x) {',
      '    abstract = true;',
      '  }',
      '  abstract ||= x;',
      '  return abstract === true;',
      '}',
    ].join('\n');
    const r = await symbols('src/b.ts', code);
    expect(r.problem).toBeUndefined();
    // Method abstract không có thân nên adapter vốn không tạo nút cho nó (không liên quan tới bản vá).
    expect(r.symbols.map((s) => s.qn)).toEqual(['Base', 'scan']);
    expect(prepareTypeScriptSource('abstract class A {}\nabstract === 1;\nconst f = abstract => 1;')).toBe(
      'abstract class A {}\nabstract === 1;\nconst f = abstract => 1;',
    );
  });

  it('file JavaScript không bị sửa', async () => {
    const r = await indexer().indexFile('src/a.js', 'const c = a < b > `t`;\n');
    expect(r.problem).toBeUndefined();
  });
});
