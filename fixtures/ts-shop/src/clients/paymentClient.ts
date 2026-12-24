import axios from 'axios';

const http = axios.create({ baseURL: 'https://pay.example.com' });

export async function charge(orderId: string, amount: number) {
  const res = await axios.post('/charges', { orderId, amount });
  return res.data;
}

export async function refund(chargeId: string) {
  await http.post('/refunds', { chargeId });
  return axios.get('/charges/' + chargeId);
}
