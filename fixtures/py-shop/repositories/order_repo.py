from db import session
from models import Order


def all_orders():
    return session.query(Order).all()


def save(order):
    session.add(order)
    session.commit()


def total_revenue():
    return session.execute("SELECT SUM(total) FROM orders").scalar()


def notify():
    print("update from the server")
