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
