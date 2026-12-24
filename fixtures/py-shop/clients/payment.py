from functools import lru_cache

import requests

session = requests.Session()


@lru_cache(maxsize=32)
def get_rate(currency):
    return requests.get("/rates/" + currency).json()


def charge(order_id, amount):
    return session.post("/charges", json={"order_id": order_id, "amount": amount})
