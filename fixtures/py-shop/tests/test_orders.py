import pytest

from app import app


@pytest.fixture
def client():
    return app.test_client()


def test_create_order(client):
    res = client.post("/api/orders", json={"total": 10})
    assert res.status_code == 201


def test_list_orders(client):
    assert client.get("/api/orders").status_code == 200
