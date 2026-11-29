CREATE SEQUENCE stock_transfer_no_seq START 1;

CREATE TABLE stock_transfers (
  id SERIAL PRIMARY KEY,
  transfer_no VARCHAR(20) NOT NULL UNIQUE
    DEFAULT ('TR-' || lpad(nextval('stock_transfer_no_seq')::text, 6, '0')),
  from_warehouse_id INT NOT NULL REFERENCES warehouses(id),
  to_warehouse_id INT NOT NULL REFERENCES warehouses(id),
  status request_status NOT NULL DEFAULT 'pending',
  note TEXT,
  requested_by INT NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decided_at TIMESTAMPTZ,
  CHECK (from_warehouse_id <> to_warehouse_id)
);
CREATE INDEX idx_stock_transfers_status ON stock_transfers(status);
CREATE INDEX idx_stock_transfers_requested_by ON stock_transfers(requested_by);

CREATE TABLE stock_transfer_items (
  id SERIAL PRIMARY KEY,
  transfer_id INT NOT NULL REFERENCES stock_transfers(id) ON DELETE CASCADE,
  product_id INT NOT NULL REFERENCES products(id),
  quantity NUMERIC(14,3) NOT NULL CHECK (quantity > 0),
  UNIQUE (transfer_id, product_id)
);
