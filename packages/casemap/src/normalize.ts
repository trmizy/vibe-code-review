/**
 * Text normalisation for matching: lower case, no Vietnamese diacritics, single spaces.
 * "Đau NGỰC  quá" and "dau nguc qua" both become "dau nguc qua".
 */
export function normalize(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** Lower case and single spaces, diacritics kept (NFC, so "nghỉ" typed two ways compares equal). */
export function lowerKeepMarks(text: string): string {
  return text.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim();
}

/** True when the text has Vietnamese diacritics (or other combining marks, or đ). */
export function hasMarks(text: string): boolean {
  return normalize(text) !== lowerKeepMarks(text);
}

/**
 * Whether `word` appears in `text` as a whole word or phrase.
 * - A word written with diacritics must match them: "nghỉ" does not match "nghĩ".
 * - A word written without diacritics matches both: "cap cuu" matches "cấp cứu" and "cap cuu".
 * - Whole words only: "lung" does not match "lunge", "đau" does not match "đauu".
 */
export function containsWord(text: string, word: string): boolean {
  const strict = hasMarks(word);
  const hay = strict ? lowerKeepMarks(text) : normalize(text);
  const needle = strict ? lowerKeepMarks(word) : normalize(word);
  if (!needle) return false;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}\\p{M}])${escaped}(?![\\p{L}\\p{N}\\p{M}])`, 'u').test(hay);
}
