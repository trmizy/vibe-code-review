import { describe, expect, it } from 'vitest';
import { isToExtensionMessage, isToWebviewMessage } from '../src/index.js';

describe('isToExtensionMessage', () => {
  it('nhận message hợp lệ', () => {
    expect(isToExtensionMessage({ type: 'ready' })).toBe(true);
    expect(isToExtensionMessage({ type: 'refresh' })).toBe(true);
    expect(isToExtensionMessage({ type: 'open', id: 'function:a.ts#f' })).toBe(true);
    const options = { scope: 'direct', includeCallers: true, includeSchema: false, preset: 'ai' };
    expect(isToExtensionMessage({ type: 'extract', requestId: 1, id: 'x', options, action: 'copy' })).toBe(true);
    expect(isToExtensionMessage({ type: 'extractRoute', requestId: 2, from: 'a', to: 'b', options, action: 'preview' })).toBe(true);
    expect(isToExtensionMessage({ type: 'changes' })).toBe(true);
    expect(isToExtensionMessage({ type: 'openAt', file: 'src/a.ts', line: 3 })).toBe(true);
    expect(isToExtensionMessage({ type: 'openAt', file: 'src/a.ts', line: 0 })).toBe(false);
    expect(isToExtensionMessage({ type: 'openAt', file: 'src/a.ts', line: 1.5 })).toBe(false);
    expect(isToExtensionMessage({ type: 'extractRoute', requestId: 2, from: 'a', options, action: 'preview' })).toBe(false);
  });

  it('từ chối extract sai kiểu', () => {
    const options = { scope: 'direct', includeCallers: true, includeSchema: false, preset: 'ai' };
    expect(isToExtensionMessage({ type: 'extract', requestId: 1, id: 'x', options, action: 'delete' })).toBe(false);
    expect(isToExtensionMessage({ type: 'extract', requestId: 1, id: 'x', options: { ...options, scope: 'everything' }, action: 'copy' })).toBe(false);
    expect(isToExtensionMessage({ type: 'extract', requestId: 1, id: 'x', options: { ...options, includeCallers: 'yes' }, action: 'copy' })).toBe(false);
    expect(isToExtensionMessage({ type: 'extract', id: 'x', options, action: 'copy' })).toBe(false);
  });

  it('từ chối giá trị không phải message', () => {
    for (const bad of [null, undefined, 42, 'ready', [], {}, { type: 'unknown' }, { type: 'open' }, { type: 'open', id: 1 }, { type: 'init', workspaceName: 'x' }]) {
      expect(isToExtensionMessage(bad)).toBe(false);
    }
  });
});

describe('isToWebviewMessage', () => {
  it('nhận init có tên hoặc null', () => {
    expect(isToWebviewMessage({ type: 'init', workspaceName: 'shop' })).toBe(true);
    expect(isToWebviewMessage({ type: 'init', workspaceName: 'cửa hàng 🛒' })).toBe(true);
    expect(isToWebviewMessage({ type: 'init', workspaceName: null })).toBe(true);
  });

  it('nhận graph, status, reveal hợp lệ', () => {
    expect(isToWebviewMessage({ type: 'graph', nodes: [], edges: [], stats: { files: 0, skipped: 0, problems: 0, durationMs: 1 } })).toBe(true);
    expect(isToWebviewMessage({ type: 'status', state: 'scanning', text: 'Đang quét' })).toBe(true);
    expect(isToWebviewMessage({ type: 'reveal', id: 'x' })).toBe(true);
    expect(isToWebviewMessage({ type: 'focusSearch' })).toBe(true);
    expect(isToWebviewMessage({ type: 'changes', report: { status: 'ok', noCommits: false, files: [], changed: [], deleted: [] } })).toBe(true);
    expect(isToWebviewMessage({ type: 'changes', report: { status: 'ok' } })).toBe(false);
    expect(isToWebviewMessage({ type: 'graph', nodes: [], edges: [], stats: { files: 0, skipped: 0, problems: 0, durationMs: 1 }, terms: { a: 'x y' } })).toBe(true);
    expect(isToWebviewMessage({ type: 'init', workspaceName: 'a', dictionary: { 'giỏ hàng': ['cart'] } })).toBe(true);
  });

  it('từ chối từ điển và terms sai kiểu', () => {
    expect(isToWebviewMessage({ type: 'init', workspaceName: 'a', dictionary: { x: 'cart' } })).toBe(false);
    expect(isToWebviewMessage({ type: 'init', workspaceName: 'a', dictionary: [] })).toBe(false);
    expect(isToWebviewMessage({ type: 'init', workspaceName: 'a', dictionary: { x: [1] } })).toBe(false);
    expect(isToWebviewMessage({ type: 'graph', nodes: [], edges: [], stats: {}, terms: [] })).toBe(false);
  });

  it('từ chối message sai kiểu', () => {
    expect(isToWebviewMessage({ type: 'init' })).toBe(false);
    expect(isToWebviewMessage({ type: 'init', workspaceName: 1 })).toBe(false);
    expect(isToWebviewMessage({ type: 'ready' })).toBe(false);
    expect(isToWebviewMessage({ type: 'graph', nodes: {} })).toBe(false);
    expect(isToWebviewMessage({ type: 'status', state: 'weird', text: '' })).toBe(false);
    expect(isToWebviewMessage(null)).toBe(false);
  });
});
