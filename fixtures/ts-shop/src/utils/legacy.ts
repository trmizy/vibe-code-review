/** Bản cũ, trùng tên với utils/money.ts. Không ai import. */
export function formatPrice(n: number): string {
  return `USD ${n.toFixed(2)}`;
}
