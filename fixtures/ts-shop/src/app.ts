import express from 'express';
import { ordersRouter } from './routes/orders';

export const app = express();

app.use(express.json());
app.use('/api', ordersRouter);

// Kiểm tra server còn sống.
app.get('/health', (req, res) => {
  res.json({ ok: true });
});

export function start(port: number) {
  return app.listen(port);
}
