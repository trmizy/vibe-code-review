import repositories.order_repo as repo
from services.order_service import OrderService, calculate_total
from utils.vi import bo_dau


class SearchService(OrderService):
    def __init__(self):
        super().__init__()

    def search(self, q):
        key = bo_dau(q)
        rows = repo.all_orders()
        return [r for r in rows if key in str(r)] + self.find_all()

    def total(self, items):
        return calculate_total(items) + len(items)
