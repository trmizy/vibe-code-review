/**
 * Lịch sử chọn trên bản đồ, giống nút Back của trình duyệt: mỗi lần chọn sang ô khác thì ghi lại ô cũ,
 * quay lại thì lấy ô gần nhất còn tồn tại (đồ thị có thể đổi sau khi quét lại).
 */
export class SelectionHistory {
  private readonly stack: string[] = [];

  constructor(private readonly limit = 50) {}

  /** Ghi nhận việc chuyển từ `from` sang `to`. Không ghi khi không có ô cũ hoặc chọn lại đúng ô đó. */
  record(from: string | undefined, to: string | undefined): void {
    if (!from || from === to) return;
    if (this.stack[this.stack.length - 1] !== from) this.stack.push(from);
    if (this.stack.length > this.limit) this.stack.shift();
  }

  /** Ô sẽ quay về nếu bấm Back (không lấy ra). Bỏ dần các ô không còn tồn tại hoặc trùng ô đang chọn. */
  peek(exists: (id: string) => boolean, current: string | undefined): string | undefined {
    this.prune(exists, current);
    return this.stack[this.stack.length - 1];
  }

  /** Lấy ra ô để quay về; undefined nếu không còn gì. */
  back(exists: (id: string) => boolean, current: string | undefined): string | undefined {
    this.prune(exists, current);
    return this.stack.pop();
  }

  get size(): number {
    return this.stack.length;
  }

  clear(): void {
    this.stack.length = 0;
  }

  private prune(exists: (id: string) => boolean, current: string | undefined): void {
    while (this.stack.length > 0) {
      const top = this.stack[this.stack.length - 1] as string;
      if (top !== current && exists(top)) return;
      this.stack.pop();
    }
  }
}
