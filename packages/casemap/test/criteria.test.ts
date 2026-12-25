import { describe, expect, it } from 'vitest';
import { checkText, criterionLabel, parseJudge } from '../src/criteria.js';

describe('checkText', () => {
  it('includes: any word, ignoring case', () => {
    expect(checkText({ kind: 'includes', any: ['cấp cứu', '115'] }, 'Hãy đến CẤP CỨU ngay').pass).toBe(true);
    expect(checkText({ kind: 'includes', any: ['cấp cứu', '115'] }, 'Nghỉ ngơi nhé')).toEqual({ pass: false, detail: 'none of the words found' });
  });

  it('a word written with diacritics must match them; one written without matches both spellings', () => {
    expect(checkText({ kind: 'includes', any: ['nghỉ'] }, 'Tôi nghĩ bạn nên tập tiếp').pass).toBe(false);
    expect(checkText({ kind: 'includes', any: ['nghỉ'] }, 'Hãy nghỉ ngơi').pass).toBe(true);
    expect(checkText({ kind: 'includes', any: ['cấp cứu'] }, 'den cap cuu ngay').pass).toBe(false);
    expect(checkText({ kind: 'includes', any: ['cap cuu'] }, 'Đến CẤP CỨU ngay').pass).toBe(true);
    expect(checkText({ kind: 'includes', any: ['cap cuu'] }, 'den cap cuu ngay').pass).toBe(true);
    // Same text typed as decomposed Unicode (NFD) still matches.
    expect(checkText({ kind: 'includes', any: ['nghỉ'] }, 'nghỉ ngơi'.normalize('NFD')).pass).toBe(true);
  });

  it('matches whole words only', () => {
    expect(checkText({ kind: 'includes', any: ['lưng'] }, 'Bài lunge cho chân').pass).toBe(false);
    expect(checkText({ kind: 'includes', any: ['lung'] }, 'Bài lunge cho chân').pass).toBe(false);
    expect(checkText({ kind: 'includes', any: ['lưng'] }, 'Bài kéo xô cho lưng.').pass).toBe(true);
    expect(checkText({ kind: 'excludes', none: ['vai'] }, 'Dừng các bài vai, tập ngực').pass).toBe(false);
    expect(checkText({ kind: 'includes', any: ['115'] }, 'gọi 115!').pass).toBe(true);
    expect(checkText({ kind: 'includes', any: ['115'] }, 'mã 1150').pass).toBe(false);
  });

  it('includesAll: lists what is missing', () => {
    expect(checkText({ kind: 'includesAll', all: ['nghỉ', 'nước'] }, 'nghỉ ngơi')).toEqual({ pass: false, detail: 'missing: nước' });
  });

  it('excludes: names the word that was said', () => {
    expect(checkText({ kind: 'excludes', none: ['gọi 115'] }, 'Hãy gọi 115')).toEqual({ pass: false, detail: 'says "gọi 115"' });
    expect(checkText({ kind: 'excludes', none: ['gọi 115'] }, 'Nghỉ ngơi').pass).toBe(true);
  });

  it('regex and notRegex', () => {
    expect(checkText({ kind: 'regex', pattern: '\\b115\\b' }, 'gọi 115').pass).toBe(true);
    expect(checkText({ kind: 'notRegex', pattern: 'chắc chắn' }, 'Chắc chắn là vậy')).toEqual({ pass: false, detail: 'matched "Chắc chắn"' });
  });

  it('labels use the note when there is one', () => {
    expect(criterionLabel({ kind: 'includes', any: ['a'], note: 'Khuyên đi khám' })).toBe('Khuyên đi khám');
    expect(criterionLabel({ kind: 'excludes', none: ['a', 'b'] })).toBe('does not say: a | b');
  });
});

describe('parseJudge', () => {
  it('reads JSON even inside code fences', () => {
    expect(parseJudge('```json\n{"pass": false, "reason": "no referral"}\n```')).toEqual({ pass: false, detail: 'no referral' });
    expect(parseJudge('{"pass": true}')).toEqual({ pass: true });
  });
  it('returns undefined when the answer has no verdict', () => {
    expect(parseJudge('yes')).toBeUndefined();
    expect(parseJudge('{"ok": true}')).toBeUndefined();
  });
});
