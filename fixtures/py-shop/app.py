from flask import Flask

from routes.orders import bp as orders_bp

app = Flask(__name__)
app.register_blueprint(orders_bp, url_prefix="/api")


@app.route("/health")
def health():
    """Kiểm tra server còn sống."""
    return {"ok": True}


def create_app():
    return app
