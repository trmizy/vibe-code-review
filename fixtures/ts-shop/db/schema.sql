-- Bảng thanh toán
CREATE TABLE IF NOT EXISTS payments (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  amount INTEGER NOT NULL
);

CREATE TABLE audit_log (
  id SERIAL PRIMARY KEY,
  message TEXT
);
