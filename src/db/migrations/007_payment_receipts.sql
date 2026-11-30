CREATE SEQUENCE payment_receipt_no_seq START 1;

CREATE TABLE payment_receipts (
  id SERIAL PRIMARY KEY,
  receipt_no TEXT NOT NULL UNIQUE DEFAULT ('RC-' || lpad(nextval('payment_receipt_no_seq')::text, 6, '0')),
  customer_id INT NOT NULL REFERENCES customers(id),
  amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  method TEXT NOT NULL,
  reference TEXT,
  note TEXT,
  created_by INT NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE payments ADD COLUMN receipt_id INT NULL REFERENCES payment_receipts(id);

CREATE INDEX IF NOT EXISTS idx_payments_receipt_id ON payments (receipt_id);
CREATE INDEX IF NOT EXISTS idx_payments_received_at ON payments (received_at DESC);
CREATE INDEX IF NOT EXISTS idx_sales_orders_status_confirmed_at ON sales_orders (status, confirmed_at);
CREATE INDEX IF NOT EXISTS idx_sales_orders_created_at ON sales_orders (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_stock_movements_created_at ON stock_movements (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_user_created_at ON notifications (user_id, created_at DESC);
