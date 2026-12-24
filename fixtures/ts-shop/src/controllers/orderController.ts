import type { Request, Response } from 'express';
import { OrderService } from '../services/orderService';

const service = new OrderService();

/**
 * Danh sách đơn hàng.
 * @param req request
 */
export const list = async (req: Request, res: Response) => {
  const items = await service.findAll();
  res.json(items.map((o) => o.id));
};

export function remove(req: Request, res: Response) {
  service.remove(req.params.id ?? '');
  res.status(204).end();
}

export const orderController = {
  // Xem chi tiết một đơn.
  show(req: Request, res: Response) {
    res.json(service.findById(req.params.id ?? ''));
  },
  update: async (req: Request, res: Response) => {
    res.json(await service.update(req.params.id ?? '', req.body));
  },
};
