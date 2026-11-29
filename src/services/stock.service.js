const { pool } = require('../db/pool');
const { httpError } = require('./approval/approval.service');
const { withTransaction } = require('./transaction');

async function list({ page, limit, warehouseId, productId }) {
  const offset = (page - 1) * limit;
  const params = [warehouseId ?? null, productId ?? null, limit, offset];
  const [items, count] = await Promise.all([
    pool.query(
      `SELECT ws.warehouse_id, w.name AS warehouse_name, ws.product_id, p.sku, p.name AS product_name,
              p.unit, ws.quantity, p.reorder_level, (ws.quantity <= p.reorder_level) AS low_stock, ws.updated_at
       FROM warehouse_stock ws JOIN warehouses w ON w.id = ws.warehouse_id JOIN products p ON p.id = ws.product_id
       WHERE ($1::int IS NULL OR ws.warehouse_id = $1) AND ($2::int IS NULL OR ws.product_id = $2)
       ORDER BY w.name, p.name LIMIT $3 OFFSET $4`, params,
    ),
    pool.query('SELECT COUNT(*)::int AS total FROM warehouse_stock WHERE ($1::int IS NULL OR warehouse_id = $1) AND ($2::int IS NULL OR product_id = $2)', params.slice(0, 2)),
  ]);
  return { items: items.rows, page, limit, total: count.rows[0].total };
}

async function movements({ page, limit, warehouseId, productId }) {
  const offset = (page - 1) * limit;
  const params = [warehouseId ?? null, productId ?? null, limit, offset];
  const [items, count] = await Promise.all([
    pool.query(
      `SELECT sm.*, w.name AS warehouse_name, p.sku, p.name AS product_name, p.unit
       FROM stock_movements sm JOIN warehouses w ON w.id = sm.warehouse_id JOIN products p ON p.id = sm.product_id
       WHERE ($1::int IS NULL OR sm.warehouse_id = $1) AND ($2::int IS NULL OR sm.product_id = $2)
       ORDER BY sm.created_at DESC, sm.id DESC LIMIT $3 OFFSET $4`, params,
    ),
    pool.query('SELECT COUNT(*)::int AS total FROM stock_movements WHERE ($1::int IS NULL OR warehouse_id = $1) AND ($2::int IS NULL OR product_id = $2)', params.slice(0, 2)),
  ]);
  return { items: items.rows, page, limit, total: count.rows[0].total };
}

async function availability({ page, limit, warehouseId, productId, search }) {
  const offset = (page - 1) * limit;
  const params = [warehouseId ?? null, productId ?? null, search ? `%${search}%` : null];
  const fromWhere = `FROM products p
    JOIN warehouses w ON ($1::int IS NULL OR w.id = $1) AND w.is_active = TRUE
    LEFT JOIN warehouse_stock ws ON ws.warehouse_id = w.id AND ws.product_id = p.id
    WHERE p.is_active = TRUE
      AND ($2::int IS NULL OR p.id = $2)
      AND ($3::text IS NULL OR p.name ILIKE $3 OR p.sku ILIKE $3)
      AND ($1::int IS NOT NULL OR ws.product_id IS NOT NULL)`;
  const [items, count] = await Promise.all([
    pool.query(
      `SELECT w.id AS warehouse_id, w.name AS warehouse_name,
              p.id AS product_id, p.sku, p.name AS product_name, p.unit, p.unit_price,
              COALESCE(ws.quantity, 0)::numeric(14,3)::text AS available_quantity,
              CASE
                WHEN COALESCE(ws.quantity, 0) = 0 THEN 'out_of_stock'
                WHEN ws.quantity <= p.reorder_level THEN 'low'
                ELSE 'in_stock'
              END AS availability_status
       ${fromWhere}
       ORDER BY w.name, p.name, p.id LIMIT $4 OFFSET $5`, [...params, limit, offset],
    ),
    pool.query(`SELECT COUNT(*)::int AS total ${fromWhere}`, params),
  ]);
  return { items: items.rows, page, limit, total: count.rows[0].total };
}

async function stockIn({ warehouse_id, product_id, quantity, note }, actorId) {
  return withTransaction(async (client) => {
    const product = await client.query('SELECT id, is_active FROM products WHERE id = $1', [product_id]);
    const warehouse = await client.query('SELECT id, is_active FROM warehouses WHERE id = $1', [warehouse_id]);
    if (!product.rowCount) throw httpError('Product not found', 404);
    if (!product.rows[0].is_active) throw httpError('Cannot receive stock for an inactive product', 409);
    if (!warehouse.rowCount) throw httpError('Warehouse not found', 404);
    if (!warehouse.rows[0].is_active) throw httpError('Cannot receive stock into an inactive warehouse', 409);
    const stock = await client.query(
      `INSERT INTO warehouse_stock (warehouse_id, product_id, quantity)
       VALUES ($1, $2, $3)
       ON CONFLICT (warehouse_id, product_id) DO UPDATE
       SET quantity = warehouse_stock.quantity + EXCLUDED.quantity, updated_at = NOW()
       RETURNING quantity`, [warehouse_id, product_id, quantity],
    );
    const movement = await client.query(
      `INSERT INTO stock_movements (warehouse_id, product_id, movement_type, quantity_change, balance_after, note, created_by)
       VALUES ($1, $2, 'stock_in', $3, $4, $5, $6) RETURNING *`,
      [warehouse_id, product_id, quantity, stock.rows[0].quantity, note ?? null, actorId],
    );
    return { balance: stock.rows[0].quantity, movement: movement.rows[0] };
  });
}

async function adjustment({ warehouse_id, product_id, quantity_change, reason }, actorId) {
  return withTransaction(async (client) => {
    const product = await client.query('SELECT id, is_active FROM products WHERE id = $1', [product_id]);
    const warehouse = await client.query('SELECT id, is_active FROM warehouses WHERE id = $1', [warehouse_id]);
    if (!product.rowCount) throw httpError('Product not found', 404);
    if (!product.rows[0].is_active) throw httpError('Cannot adjust stock for an inactive product', 409);
    if (!warehouse.rowCount) throw httpError('Warehouse not found', 404);
    if (!warehouse.rows[0].is_active) throw httpError('Cannot adjust stock in an inactive warehouse', 409);

    await client.query(
      `INSERT INTO warehouse_stock (warehouse_id, product_id, quantity)
       VALUES ($1, $2, 0) ON CONFLICT (warehouse_id, product_id) DO NOTHING`, [warehouse_id, product_id],
    );
    const locked = await client.query(
      'SELECT quantity FROM warehouse_stock WHERE warehouse_id = $1 AND product_id = $2 FOR UPDATE', [warehouse_id, product_id],
    );
    const next = await client.query('SELECT ($1::numeric + $2::numeric >= 0) AS valid', [locked.rows[0].quantity, quantity_change]);
    if (!next.rows[0].valid) throw httpError('Stock adjustment would make the balance negative', 409);

    const updated = await client.query(
      'UPDATE warehouse_stock SET quantity = quantity + $3::numeric, updated_at = NOW() WHERE warehouse_id = $1 AND product_id = $2 RETURNING quantity',
      [warehouse_id, product_id, quantity_change],
    );
    const movement = await client.query(
      `INSERT INTO stock_movements (warehouse_id, product_id, movement_type, quantity_change, balance_after, reference_type, note, created_by)
       VALUES ($1, $2, 'adjustment', $3::numeric, $4, 'adjustment', $5, $6) RETURNING *`,
      [warehouse_id, product_id, quantity_change, updated.rows[0].quantity, reason, actorId],
    );
    await client.query(
      `INSERT INTO audit_logs (actor_id, entity_type, entity_id, action, metadata)
       VALUES ($1, 'stock_adjustment', $2, 'adjusted', $3)`,
      [actorId, movement.rows[0].id, JSON.stringify({ warehouse_id, product_id, quantity_change, reason })],
    );
    return { balance: updated.rows[0].quantity, movement: movement.rows[0] };
  });
}

module.exports = { list, movements, availability, stockIn, adjustment };
