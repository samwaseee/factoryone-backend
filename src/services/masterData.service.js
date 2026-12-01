const { pool } = require('../db/pool');
const { httpError } = require('./approval/approval.service');

async function listCustomers({ page, limit, search, hasDues, sort }, actor) {
  const offset = (page - 1) * limit;
  const term = search ? `%${search}%` : null;
  const officerId = actor.role === 'sales_officer' ? actor.id : null;
  const result = await pool.query(
    `WITH order_payments AS (
       SELECT order_id, COALESCE(SUM(amount), 0) AS paid FROM payments GROUP BY order_id
     ), customer_balances AS (
       SELECT o.customer_id,
         COALESCE(SUM(o.total_amount - COALESCE(op.paid, 0)), 0) AS outstanding,
         COALESCE(SUM(o.total_amount - COALESCE(op.paid, 0)) FILTER (WHERE $2::int IS NULL OR o.created_by = $2), 0) AS my_outstanding
       FROM sales_orders o LEFT JOIN order_payments op ON op.order_id = o.id
       WHERE o.status = 'confirmed' GROUP BY o.customer_id
     ), filtered AS (
       SELECT c.*, COALESCE(cb.outstanding, 0) AS outstanding,
         CASE WHEN $2::int IS NULL THEN COALESCE(cb.outstanding, 0) ELSE COALESCE(cb.my_outstanding, 0) END AS my_outstanding
       FROM customers c LEFT JOIN customer_balances cb ON cb.customer_id = c.id
       WHERE ($1::text IS NULL OR c.name ILIKE $1 OR c.phone ILIKE $1)
         AND (NOT $3::boolean OR (CASE WHEN $2::int IS NULL THEN COALESCE(cb.outstanding, 0) ELSE COALESCE(cb.my_outstanding, 0) END) > 0)
     )
     SELECT filtered.*, outstanding::numeric(14,2)::text AS outstanding,
       my_outstanding::numeric(14,2)::text AS my_outstanding,
       (credit_limit - outstanding)::numeric(14,2)::text AS available_credit,
       COUNT(*) OVER()::int AS _total
     FROM filtered
     ORDER BY CASE WHEN $4::text = 'dues' THEN my_outstanding END DESC NULLS LAST,
       CASE WHEN $4::text = 'name' THEN name END ASC NULLS LAST, name ASC, id ASC
     LIMIT $5 OFFSET $6`, [term, officerId, Boolean(hasDues), sort || 'name', limit, offset],
  );
  const total = result.rows.length ? result.rows[0]._total : await countCustomers({ term, officerId, hasDues });
  return { items: result.rows.map(({ _total, ...item }) => item), page, limit, total };
}

async function countCustomers({ term, officerId, hasDues }) {
  const result = await pool.query(
    `WITH order_payments AS (SELECT order_id, SUM(amount) AS paid FROM payments GROUP BY order_id),
     balances AS (SELECT o.customer_id,
       SUM(o.total_amount - COALESCE(op.paid, 0)) AS outstanding,
       SUM(o.total_amount - COALESCE(op.paid, 0)) FILTER (WHERE $2::int IS NULL OR o.created_by = $2) AS my_outstanding
       FROM sales_orders o LEFT JOIN order_payments op ON op.order_id = o.id
       WHERE o.status = 'confirmed' GROUP BY o.customer_id)
     SELECT COUNT(*)::int AS total FROM customers c LEFT JOIN balances b ON b.customer_id = c.id
     WHERE ($1::text IS NULL OR c.name ILIKE $1 OR c.phone ILIKE $1)
       AND (NOT $3::boolean OR (CASE WHEN $2::int IS NULL THEN COALESCE(b.outstanding, 0) ELSE COALESCE(b.my_outstanding, 0) END) > 0)`,
    [term, officerId, Boolean(hasDues)],
  );
  return result.rows[0].total;
}

async function getCustomer(id, actor) {
  const result = await pool.query(
    `WITH order_balances AS (
       SELECT o.id, o.customer_id, o.status, o.total_amount, COALESCE(SUM(p.amount), 0) AS paid
       FROM sales_orders o LEFT JOIN payments p ON p.order_id = o.id
       GROUP BY o.id, o.customer_id, o.status, o.total_amount
     ), customer_totals AS (
       SELECT customer_id,
         SUM(CASE WHEN status = 'confirmed' THEN total_amount ELSE 0 END) AS total_ordered,
         SUM(paid) AS total_paid,
         SUM(CASE WHEN status = 'confirmed' THEN total_amount - paid ELSE 0 END) AS outstanding
       FROM order_balances GROUP BY customer_id
     )
     SELECT c.*,
       COALESCE(ct.total_ordered, 0)::numeric(14,2)::text AS total_ordered,
       COALESCE(ct.total_paid, 0)::numeric(14,2)::text AS total_paid,
       COALESCE(ct.outstanding, 0)::numeric(14,2)::text AS outstanding,
       CASE WHEN $2::int IS NULL THEN COALESCE(ct.outstanding, 0) ELSE COALESCE((
         SELECT SUM(o.total_amount - COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.order_id = o.id), 0))
         FROM sales_orders o WHERE o.customer_id = c.id AND o.status = 'confirmed' AND o.created_by = $2
       ), 0) END::numeric(14,2)::text AS my_outstanding,
       (c.credit_limit - COALESCE(ct.outstanding, 0))::numeric(14,2)::text AS available_credit
     FROM customers c LEFT JOIN customer_totals ct ON ct.customer_id = c.id
     WHERE c.id = $1`, [id, actor.role === 'sales_officer' ? actor.id : null],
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
