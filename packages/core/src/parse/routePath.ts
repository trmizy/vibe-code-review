/** Ghép các phần đường dẫn route: ('orders', ':id') -> '/orders/:id'; bỏ dấu / thừa, luôn bắt đầu bằng '/'. */
export function joinRoutePath(...parts: (string | undefined)[]): string {
  const segs = parts.flatMap((p) => (p ?? '').split('/')).filter(Boolean);
  return `/${segs.join('/')}`;
}
