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

async function stockIn({ warehouse_id, product_id, quantity, note }, actorId) {
  return withTransaction(async (client) => {
    const product = await client.query('SELECT id FROM products WHERE id = $1 AND is_active = TRUE', [product_id]);
    const warehouse = await client.query('SELECT id FROM warehouses WHERE id = $1 AND is_active = TRUE', [warehouse_id]);
    if (!product.rowCount || !warehouse.rowCount) throw httpError('Product or warehouse not found', 404);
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

module.exports = { list, movements, stockIn };
