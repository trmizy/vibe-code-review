import { describe, expect, it } from 'vitest';
import { SelectionHistory } from '../src/index.js';

const all = (): boolean => true;

describe('SelectionHistory', () => {
  it('quay lại theo đúng thứ tự đã đi, như nút Back của trình duyệt', () => {
    const h = new SelectionHistory();
    h.record(undefined, 'a'); // lần chọn đầu tiên: chưa có gì để quay về
    h.record('a', 'b');
    h.record('b', 'c');
    expect(h.peek(all, 'c')).toBe('b');
    expect(h.back(all, 'c')).toBe('b');
    expect(h.back(all, 'b')).toBe('a');
    expect(h.back(all, 'a')).toBeUndefined();
  });

  it('không ghi khi chọn lại đúng ô đang chọn hoặc ghi trùng liên tiếp', () => {
    const h = new SelectionHistory();
    h.record('a', 'a');
    expect(h.size).toBe(0);
    h.record('a', undefined); // bấm ra chỗ trống vẫn quay lại được ô vừa xem
    h.record('a', 'b');
    expect(h.size).toBe(1);
    expect(h.back(all, 'b')).toBe('a');
  });

  it('bỏ qua ô không còn trên bản đồ và ô trùng ô đang chọn', () => {
    const h = new SelectionHistory();
    h.record('a', 'b');
    h.record('b', 'gone');
    h.record('gone', 'a');
    const exists = (id: string): boolean => id !== 'gone';
    // Đỉnh là "gone" (đã mất) rồi tới "b": quay về "b".
    expect(h.peek(exists, 'a')).toBe('b');
    expect(h.back(exists, 'a')).toBe('b');
    // Còn lại "a" nhưng đó là ô đang chọn nên không quay về chính nó.
    expect(h.back(exists, 'a')).toBeUndefined();
  });

  it('giới hạn độ dài, bỏ mục cũ nhất', () => {
    const h = new SelectionHistory(3);
    for (const [from, to] of [['a', 'b'], ['b', 'c'], ['c', 'd'], ['d', 'e']] as const) h.record(from, to);
    expect(h.size).toBe(3);
    expect([h.back(all, 'e'), h.back(all, 'd'), h.back(all, 'c'), h.back(all, 'b')]).toEqual(['d', 'c', 'b', undefined]);
  });
});
