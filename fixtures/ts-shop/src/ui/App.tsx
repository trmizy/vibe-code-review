import OrderList from './OrderCard';
const { calculateTotal } = require('../services/orderService');

export function App() {
  return <OrderList ids={[String(calculateTotal([]))]} />;
}
