import request from 'supertest';
import { app } from '../src/app';

function makeOrder(total = 10) {
  return { total };
}

describe('orders API', () => {
  it('tạo đơn hàng', async () => {
    const res = await request(app).post('/api/orders').send(makeOrder());
    expect(res.status).toBe(201);
  });

  it('liệt kê đơn hàng', async () => {
    await request(app).get('/api/orders').expect(200);
  });
});
