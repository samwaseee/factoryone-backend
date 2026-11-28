const { pool } = require('../db/pool');
const { httpError } = require('./approval/approval.service');

async function listCustomers({ page, limit, search }) {
  const offset = (page - 1) * limit;
  const values = [search ? `%${search}%` : null, limit, offset];
  const [items, count] = await Promise.all([
    pool.query(
      `SELECT c.* FROM customers c
       WHERE ($1::text IS NULL OR c.name ILIKE $1)
       ORDER BY c.name, c.id LIMIT $2 OFFSET $3`, values,
    ),
    pool.query('SELECT COUNT(*)::int AS total FROM customers WHERE ($1::text IS NULL OR name ILIKE $1)', [values[0]]),
  ]);
  return { items: items.rows, page, limit, total: count.rows[0].total };
}

async function getCustomer(id) {
  const result = await pool.query(
    `WITH order_balances AS (
       SELECT o.id, o.customer_id, o.status, o.total_amount, COALESCE(SUM(p.amount), 0) AS paid
       FROM sales_orders o LEFT JOIN payments p ON p.order_id = o.id
       GROUP BY o.id, o.customer_id, o.status, o.total_amount
     ), customer_totals AS (
       SELECT customer_id,
         SUM(CASE WHEN status <> 'cancelled' THEN total_amount ELSE 0 END) AS total_ordered,
         SUM(paid) AS total_paid,
         SUM(CASE WHEN status = 'confirmed' THEN total_amount - paid ELSE 0 END) AS outstanding
       FROM order_balances GROUP BY customer_id
     )
     SELECT c.*,
       COALESCE(ct.total_ordered, 0)::numeric(14,2)::text AS total_ordered,
       COALESCE(ct.total_paid, 0)::numeric(14,2)::text AS total_paid,
       COALESCE(ct.outstanding, 0)::numeric(14,2)::text AS outstanding
     FROM customers c LEFT JOIN customer_totals ct ON ct.customer_id = c.id
     WHERE c.id = $1`, [id],
  );
  if (!result.rowCount) throw httpError('Customer not found', 404);
  return result.rows[0];
}

async function createCustomer(input, actorId) {
  const result = await pool.query(
    `INSERT INTO customers (name, phone, address, credit_limit, created_by)
     VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [input.name, input.phone ?? null, input.address ?? null, input.credit_limit ?? '0', actorId],
  );
  return result.rows[0];
}

async function updateCustomer(id, input) {
  const result = await pool.query(
    `UPDATE customers SET name = COALESCE($2, name), phone = COALESCE($3, phone),
       address = COALESCE($4, address), credit_limit = COALESCE($5, credit_limit),
       is_active = COALESCE($6, is_active)
     WHERE id = $1 RETURNING *`,
    [id, input.name ?? null, input.phone ?? null, input.address ?? null, input.credit_limit ?? null, input.is_active ?? null],
  );
  if (!result.rowCount) throw httpError('Customer not found', 404);
  return result.rows[0];
}

async function listProducts({ page, limit, search }) {
  const offset = (page - 1) * limit;
  const term = search ? `%${search}%` : null;
  const [items, count] = await Promise.all([
    pool.query('SELECT * FROM products WHERE ($1::text IS NULL OR name ILIKE $1 OR sku ILIKE $1) ORDER BY name, id LIMIT $2 OFFSET $3', [term, limit, offset]),
    pool.query('SELECT COUNT(*)::int AS total FROM products WHERE ($1::text IS NULL OR name ILIKE $1 OR sku ILIKE $1)', [term]),
  ]);
  return { items: items.rows, page, limit, total: count.rows[0].total };
}

async function createProduct(input) {
  const result = await pool.query(
    `INSERT INTO products (sku, name, unit, unit_price, reorder_level)
     VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [input.sku, input.name, input.unit, input.unit_price, input.reorder_level],
  );
  return result.rows[0];
}

async function updateProduct(id, input) {
  const result = await pool.query(
    `UPDATE products SET
       sku = COALESCE($2, sku), name = COALESCE($3, name), unit = COALESCE($4, unit),
       unit_price = COALESCE($5, unit_price), reorder_level = COALESCE($6, reorder_level),
       is_active = COALESCE($7, is_active)
     WHERE id = $1 RETURNING *`,
    [id, input.sku ?? null, input.name ?? null, input.unit ?? null, input.unit_price ?? null,
      input.reorder_level ?? null, input.is_active ?? null],
  );
  if (!result.rowCount) throw httpError('Product not found', 404);
  return result.rows[0];
}

async function listWarehouses({ page, limit, search }) {
  const offset = (page - 1) * limit;
  const term = search ? `%${search}%` : null;
  const [items, count] = await Promise.all([
    pool.query('SELECT * FROM warehouses WHERE ($1::text IS NULL OR name ILIKE $1) ORDER BY name, id LIMIT $2 OFFSET $3', [term, limit, offset]),
    pool.query('SELECT COUNT(*)::int AS total FROM warehouses WHERE ($1::text IS NULL OR name ILIKE $1)', [term]),
  ]);
  return { items: items.rows, page, limit, total: count.rows[0].total };
}

async function createWarehouse(input) {
  const result = await pool.query('INSERT INTO warehouses (name, location) VALUES ($1, $2) RETURNING *', [input.name, input.location ?? null]);
  return result.rows[0];
}

module.exports = { listCustomers, getCustomer, createCustomer, updateCustomer, listProducts, createProduct, updateProduct, listWarehouses, createWarehouse };
