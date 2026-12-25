import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CodeGraph, DEFAULT_EXTRACT_OPTIONS, extract, getLang, L, langFromLocale, parseLang, setLang, STATIC_LIMITS_NOTE, staticLimitsNote } from '../src/index.js';
import { buildIndex } from '../src/node.js';
import { FIXTURES, indexer } from './helpers.js';

afterEach(() => setLang('vi'));

describe('ngôn ngữ giao diện', () => {
  it('mặc định tiếng Việt; L chọn theo setLang', () => {
    expect(getLang()).toBe('vi');
    expect(L('Quét lại', 'Rescan')).toBe('Quét lại');
    expect(staticLimitsNote()).toBe(STATIC_LIMITS_NOTE);
    setLang('en');
    expect(L('Quét lại', 'Rescan')).toBe('Rescan');
    expect(staticLimitsNote()).toMatch(/^The map reads code statically/);
  });

  it('locale bắt đầu bằng vi là tiếng Việt, còn lại là tiếng Anh', () => {
    for (const vi of ['vi', 'vi-VN', 'VI_vn', 'vi_VN.UTF-8', 'vi@latin']) expect(langFromLocale(vi)).toBe('vi');
    for (const en of ['en', 'en-US', 'fr-FR', 'video', 'C', '', undefined, null]) expect(langFromLocale(en)).toBe('en');
    expect(parseLang('en')).toBe('en');
    expect(parseLang('vi')).toBe('vi');
    expect(parseLang('auto')).toBeUndefined();
    expect(parseLang(42)).toBeUndefined();
  });

  it('trích xuất tiếng Anh: tiêu đề đổi, code giữ nguyên từng ký tự', async () => {
    const root = join(FIXTURES, 'ts-shop');
    const index = buildIndex(await indexer().scan(root));
    const graph = new CodeGraph(index.nodes, index.edges);
    const readFile = (file: string) => readFileSync(join(root, file), 'utf8');
    const id = 'method:src/services/orderService.ts#OrderService.create';
    const vi = extract(graph, id, { ...DEFAULT_EXTRACT_OPTIONS, scope: 'self' }, { readFile })?.markdown ?? '';
    setLang('en');
    const en = extract(graph, id, { ...DEFAULT_EXTRACT_OPTIONS, scope: 'self' }, { readFile })?.markdown ?? '';
    expect(vi).toMatch(/^# Trích xuất: OrderService\.create$/m);
    expect(en).toMatch(/^# Extract: OrderService\.create$/m);
    expect(en).toMatch(/^- Scope: this code only$/m);
    expect(en).toMatch(/^### src\/services\/orderService\.ts \(lines \d+-\d+\)$/m);
    expect(en).not.toMatch(/Trích xuất|Phạm vi|dòng code/);
    // Phần code (trong khối ```) giống hệt nhau ở hai ngôn ngữ.
    const code = (md: string) => md.slice(md.indexOf('```'));
    expect(code(en)).toBe(code(vi));
  });
});
