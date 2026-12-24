import { prisma } from '../db/client';
import type { Order } from '../services/orderService';

export async function findOrders(): Promise<Order[]> {
  return prisma.order.findMany();
}

export async function saveOrder(order: Order) {
  logger.info('update from the server');
  await prisma.order.create({ data: order });
  return prisma.$executeRaw`INSERT INTO audit_log (message) VALUES (${order.id})`;
}

export async function paymentsFor(orderId: string) {
  return prisma.$queryRawUnsafe('SELECT id, amount FROM payments WHERE order_id = $1', orderId);
}

export function describeOrder(order: Order): string {
  return `Order ${order.id}`;
}
