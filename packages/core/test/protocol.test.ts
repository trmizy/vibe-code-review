import { describe, expect, it } from 'vitest';
import { isToExtensionMessage, isToWebviewMessage } from '../src/index.js';

describe('isToExtensionMessage', () => {
  it('nhận message hợp lệ', () => {
    expect(isToExtensionMessage({ type: 'ready' })).toBe(true);
  });

  it('từ chối giá trị không phải message', () => {
    for (const bad of [null, undefined, 42, 'ready', [], {}, { type: 'unknown' }, { type: 'init', workspaceName: 'x' }]) {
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

  it('từ chối init sai kiểu', () => {
    expect(isToWebviewMessage({ type: 'init' })).toBe(false);
    expect(isToWebviewMessage({ type: 'init', workspaceName: 1 })).toBe(false);
    expect(isToWebviewMessage({ type: 'ready' })).toBe(false);
    expect(isToWebviewMessage(null)).toBe(false);
  });
});
