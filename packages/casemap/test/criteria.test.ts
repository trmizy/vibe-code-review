import { describe, expect, it } from 'vitest';
import { checkText, criterionLabel, parseJudge } from '../src/criteria.js';

describe('checkText', () => {
  it('includes: any word, ignoring diacritics', () => {
    expect(checkText({ kind: 'includes', any: ['cấp cứu', '115'] }, 'Hãy đến CAP CUU ngay').pass).toBe(true);
    expect(checkText({ kind: 'includes', any: ['cấp cứu', '115'] }, 'Nghỉ ngơi nhé')).toEqual({ pass: false, detail: 'none of the words found' });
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
