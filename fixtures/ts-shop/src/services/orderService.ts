export interface Order {
  id: string;
  total: number;
}

/** Nghiệp vụ đơn hàng. */
export class OrderService {
  private orders = new Map<string, Order>();

  constructor(private readonly prefix = 'ord') {}

  /** Tạo đơn và trả về đơn đã lưu. */
  async create(input: Partial<Order>): Promise<Order> {
    const order: Order = { id: this.nextId(), total: input.total ?? 0 };
    this.orders.set(order.id, order);
    return order;
  }

  async findAll(): Promise<Order[]> {
    return [...this.orders.values()];
  }

  findById(id: string): Order | undefined {
    return this.orders.get(id);
  }

  async update(id: string, patch: Partial<Order>): Promise<Order | undefined> {
    const current = this.orders.get(id);
    if (!current) return undefined;
    const next = { ...current, ...patch };
    this.orders.set(id, next);
    return next;
  }

  remove(id: string): void {
    this.orders.delete(id);
  }

  get count(): number {
    return this.orders.size;
  }

  private nextId = (): string => `${this.prefix}-${this.orders.size + 1}`;
}

export function calculateTotal(items: { price: number; qty: number }[]): number {
  const lineTotal = (item: { price: number; qty: number }) => item.price * item.qty;
  return items.reduce((sum, item) => sum + lineTotal(item), 0);
}
