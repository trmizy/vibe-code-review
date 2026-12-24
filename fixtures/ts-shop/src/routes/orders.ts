import { Router } from 'express';
import * as ctrl from '../controllers/orderController';
import { auth } from '../middleware/auth';
import { OrderService } from '../services/orderService';

export const ordersRouter = Router();
const service = new OrderService();

ordersRouter.get('/orders', ctrl.list);

/** Tạo đơn hàng mới. */
ordersRouter.post('/orders', auth, async (req, res) => {
  function validate(body: unknown) {
    return body !== null;
  }
  if (!validate(req.body)) {
    return res.status(400).end();
  }
  const order = await service.create(req.body);
  res.status(201).json(order);
});

ordersRouter.delete('/orders/:id', auth, ctrl.remove);

ordersRouter.patch(
  '/orders/:id',
  auth,
  ctrl.orderController.update,
);
