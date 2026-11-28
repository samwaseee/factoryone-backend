-- 004_sales_inventory.sql
-- Customers, products, warehouses, stock, sales orders and collections.
-- Money: NUMERIC(14,2) in BDT. Stock: NUMERIC(14,3) (supports tonnes / kg).

-- ---------- Enums ----------
CREATE TYPE sales_order_status AS ENUM ('draft', 'confirmed', 'cancelled');
CREATE TYPE payment_method     AS ENUM ('cash', 'bank', 'mobile');
CREATE TYPE stock_movement_type AS ENUM (
  'stock_in', 'sale', 'sale_cancel', 'transfer_out', 'transfer_in', 'adjustment'
);

-- ---------- Master data ----------
CREATE TABLE customers (
  id           SERIAL PRIMARY KEY,
  name         VARCHAR(150) NOT NULL,
  phone        VARCHAR(30),
  address      TEXT,
  credit_limit NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (credit_limit >= 0),
  is_active    BOOLEAN NOT NULL DEFAULT TRUE,
  created_by   INT REFERENCES users(id),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_customers_name ON customers (LOWER(name));

CREATE TABLE products (
  id         SERIAL PRIMARY KEY,
  sku        VARCHAR(50) NOT NULL UNIQUE,
  name       VARCHAR(150) NOT NULL,
  unit       VARCHAR(20) NOT NULL DEFAULT 'tonne',
  unit_price NUMERIC(14,2) NOT NULL CHECK (unit_price >= 0),
  reorder_level NUMERIC(14,3) NOT NULL DEFAULT 0 CHECK (reorder_level >= 0),
  is_active  BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE warehouses (
  id         SERIAL PRIMARY KEY,
  name       VARCHAR(120) NOT NULL UNIQUE,
  location   VARCHAR(200),
  is_active  BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ---------- Stock: balance + ledger ----------
CREATE TABLE warehouse_stock (
  warehouse_id INT NOT NULL REFERENCES warehouses(id),
  product_id   INT NOT NULL REFERENCES products(id),
  quantity     NUMERIC(14,3) NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (warehouse_id, product_id)
);

CREATE TABLE stock_movements (
  id              BIGSERIAL PRIMARY KEY,
  warehouse_id    INT NOT NULL REFERENCES warehouses(id),
  product_id      INT NOT NULL REFERENCES products(id),
  movement_type   stock_movement_type NOT NULL,
  quantity_change NUMERIC(14,3) NOT NULL CHECK (quantity_change <> 0),
  balance_after   NUMERIC(14,3) NOT NULL CHECK (balance_after >= 0),
  reference_type  VARCHAR(30),
  reference_id    INT,
  note            TEXT,
  created_by      INT REFERENCES users(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_stock_movements_wp ON stock_movements (warehouse_id, product_id, created_at DESC);
CREATE INDEX idx_stock_movements_ref ON stock_movements (reference_type, reference_id);

-- ---------- Sales orders ----------
CREATE SEQUENCE sales_order_no_seq START 1;

CREATE TABLE sales_orders (
  id           SERIAL PRIMARY KEY,
  order_no     VARCHAR(20) NOT NULL UNIQUE
               DEFAULT ('SO-' || lpad(nextval('sales_order_no_seq')::text, 6, '0')),
  customer_id  INT NOT NULL REFERENCES customers(id),
  warehouse_id INT NOT NULL REFERENCES warehouses(id),
  status       sales_order_status NOT NULL DEFAULT 'draft',
  total_amount NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (total_amount >= 0),
  note         TEXT,
  created_by   INT NOT NULL REFERENCES users(id),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  confirmed_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ
);
CREATE INDEX idx_sales_orders_customer ON sales_orders (customer_id, status);
CREATE INDEX idx_sales_orders_created_by ON sales_orders (created_by, created_at DESC);

CREATE TABLE sales_order_items (
  id         SERIAL PRIMARY KEY,
  order_id   INT NOT NULL REFERENCES sales_orders(id) ON DELETE CASCADE,
  product_id INT NOT NULL REFERENCES products(id),
  quantity   NUMERIC(14,3) NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(14,2) NOT NULL CHECK (unit_price >= 0),
  line_total NUMERIC(14,2) NOT NULL CHECK (line_total >= 0),
  UNIQUE (order_id, product_id)
);

-- ---------- Collections ----------
-- Outstanding for an order = total_amount - SUM(payments). Never stored.
CREATE TABLE payments (
  id          SERIAL PRIMARY KEY,
  order_id    INT NOT NULL REFERENCES sales_orders(id),
  customer_id INT NOT NULL REFERENCES customers(id),
  amount      NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  method      payment_method NOT NULL DEFAULT 'cash',
  reference   VARCHAR(100),
  received_by INT NOT NULL REFERENCES users(id),
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_payments_order ON payments (order_id);
CREATE INDEX idx_payments_customer ON payments (customer_id, received_at DESC);