from models import Order


class OrderService:
    """Nghiệp vụ đơn hàng."""

    def __init__(self):
        self._orders = {}

    def create(self, data):
        """Tạo đơn và trả về đơn đã lưu.

        Trả về dict của đơn.
        """
        order = Order(id=len(self._orders) + 1, total=data.get("total", 0))
        self._orders[order.id] = order
        return order.to_dict()

    def find_all(self):
        return [o.to_dict() for o in self._orders.values()]

    def find_by_id(self, order_id):
        order = self._orders.get(order_id)
        return order.to_dict() if order else None

    def remove(self, order_id):
        self._orders.pop(order_id, None)

    @staticmethod
    def validate(data):
        return "total" in data

    class Error(Exception):
        pass


def calculate_total(items):
    def line_total(item):
        return item["price"] * item["qty"]

    return sum(line_total(i) for i in items)


fmt_id = lambda order_id: f"ORD-{order_id}"
