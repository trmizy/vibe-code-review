from flask import Blueprint, jsonify, request

from services.order_service import OrderService

bp = Blueprint("orders", __name__)
service = OrderService()


@bp.route("/orders", methods=["GET", "POST"])
def orders():
    """Liệt kê hoặc tạo đơn hàng."""

    def parse_body():
        return request.get_json() or {}

    if request.method == "POST":
        return jsonify(service.create(parse_body())), 201
    return jsonify(service.find_all())


@bp.get("/orders/<int:order_id>")
def show_order(order_id):
    return jsonify(service.find_by_id(order_id))


@bp.delete("/orders/<int:order_id>")
@login_required
def delete_order(order_id):
    service.remove(order_id)
    return "", 204


def login_required(fn):
    return fn
