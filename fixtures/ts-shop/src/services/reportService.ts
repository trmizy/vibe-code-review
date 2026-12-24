import { findOrders as loadOrders } from '../repositories/orderRepository';
import * as repo from '../repositories/orderRepository';
import { formatPrice } from '../utils/money';
import { BaseService } from './baseService';

export class ReportService extends BaseService {
  private cache = new Map<string, string>();

  async summary(): Promise<string> {
    const orders = await loadOrders();
    this.log(`orders: ${orders.length}`);
    return orders.map((o) => formatPrice(o.total)).join(', ');
  }

  async payments(id: string) {
    const rows = await repo.paymentsFor(id);
    this.cache.set(id, 'x');
    return this.summarizeRows(rows);
  }

  private summarizeRows(rows: unknown) {
    return String(rows);
  }
}

export function ping(depth: number): number {
  return depth > 0 ? pong(depth - 1) : 0;
}

function pong(depth: number): number {
  return ping(depth);
}
