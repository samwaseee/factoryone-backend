const { pool } = require('../db/pool');
const { httpError } = require('./approval/approval.service');
const { withTransaction } = require('./transaction');

async function createWithClient(client, orderId, input, actor, order = null) {
  if (!order) {
    const found = await client.query('SELECT * FROM sales_orders WHERE id = $1 FOR UPDATE', [orderId]);
    order = found.rows[0];
  }
  if (!order) throw httpError('Sales order not found', 404);
  if (actor.role === 'sales_officer' && Number(order.created_by) !== Number(actor.id)) throw httpError('Forbidden', 403);
  if (order.status !== 'confirmed') throw httpError('Payments can only be recorded for confirmed orders', 409);
  const result = await client.query(
    `WITH paid AS (SELECT COALESCE(SUM(amount), 0) AS amount FROM payments WHERE order_id = $1)
     SELECT (paid.amount + $2::numeric <= $3::numeric) AS valid,
            paid.amount::numeric(14,2)::text AS paid_amount,
            ($3::numeric - paid.amount)::numeric(14,2)::text AS outstanding_amount
     FROM paid`, [orderId, input.amount, order.total_amount],
  );
  if (!result.rows[0].valid) throw Object.assign(httpError('Payment exceeds the outstanding amount', 409), { details: { paid_amount: result.rows[0].paid_amount, outstanding_amount: result.rows[0].outstanding_amount } });
  const inserted = await client.query(
    `INSERT INTO payments (order_id, customer_id, amount, method, reference, received_by)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [orderId, order.customer_id, input.amount, input.method, input.reference ?? null, actor.id],
  );
  const totals = await client.query(
    `SELECT COALESCE(SUM(amount), 0)::numeric(14,2)::text AS paid_amount,
            (o.total_amount - COALESCE(SUM(amount), 0))::numeric(14,2)::text AS outstanding_amount
     FROM sales_orders o LEFT JOIN payments p ON p.order_id = o.id WHERE o.id = $1 GROUP BY o.id`, [orderId],
  );
  await client.query(
    `INSERT INTO audit_logs (actor_id, entity_type, entity_id, action, metadata)
     VALUES ($1, 'payment', $2, 'received', $3)`,
    [actor.id, inserted.rows[0].id, JSON.stringify({ order_id: orderId, amount: input.amount, method: input.method })],
  );
  return { ...inserted.rows[0], ...totals.rows[0] };
}

async function create(orderId, input, actor) {
  return withTransaction((client) => createWithClient(client, orderId, input, actor));
}

async function list({ page, limit, customerId, orderId, from, to, actor }) {
  const offset = (page - 1) * limit;
  const ownerId = actor.role === 'sales_officer' ? actor.id : null;
  const params = [customerId ?? null, orderId ?? null, from ?? null, to ?? null, ownerId, limit, offset];
  const where = `WHERE ($1::int IS NULL OR p.customer_id = $1) AND ($2::int IS NULL OR p.order_id = $2)
      AND ($3::date IS NULL OR p.received_at >= $3::date)
      AND ($4::date IS NULL OR p.received_at < $4::date + INTERVAL '1 day')
      AND ($5::int IS NULL OR o.created_by = $5)`;
  const [items, count] = await Promise.all([
    pool.query(
      `SELECT p.*, c.name AS customer_name, o.order_no, u.full_name AS received_by_name
       FROM payments p JOIN customers c ON c.id = p.customer_id JOIN sales_orders o ON o.id = p.order_id
       JOIN users u ON u.id = p.received_by ${where}
       ORDER BY p.received_at DESC, p.id DESC LIMIT $6 OFFSET $7`, params,
    ),
    pool.query(`SELECT COUNT(*)::int AS total FROM payments p JOIN sales_orders o ON o.id = p.order_id ${where}`, params.slice(0, 5)),
  ]);
  return { items: items.rows, page, limit, total: count.rows[0].total };
}

async function customerLedger(customerId, { page, limit, actor }) {
  const ownerId = actor.role === 'sales_officer' ? actor.id : null;
  const offset = (page - 1) * limit;
  const [ledger, count] = await Promise.all([
    pool.query(
      `WITH events AS (
         SELECT o.created_at AS occurred_at, 1 AS event_order, o.id AS event_id, 'order'::text AS event_type,
                o.order_no AS reference, o.total_amount::numeric(14,2)::text AS amount, o.total_amount AS debit, 0::numeric AS credit
         FROM sales_orders o WHERE o.customer_id = $1 AND o.status = 'confirmed' AND ($2::int IS NULL OR o.created_by = $2)
         UNION ALL
         SELECT p.received_at, 2, p.id, 'payment', p.reference, p.amount::numeric(14,2)::text, 0::numeric, p.amount
         FROM payments p JOIN sales_orders o ON o.id = p.order_id
         WHERE p.customer_id = $1 AND o.status = 'confirmed' AND ($2::int IS NULL OR o.created_by = $2)
       ), running AS (
         SELECT *, SUM(debit - credit) OVER (ORDER BY occurred_at, event_order, event_id ROWS UNBOUNDED PRECEDING)::numeric(14,2)::text AS balance
         FROM events
       )
       SELECT occurred_at, event_type, event_id, reference, amount, balance
       FROM running ORDER BY occurred_at DESC, event_order DESC, event_id DESC LIMIT $3 OFFSET $4`,
      [customerId, ownerId, limit, offset],
    ),
    pool.query(
      `SELECT (SELECT COUNT(*) FROM sales_orders o WHERE o.customer_id = $1 AND o.status = 'confirmed' AND ($2::int IS NULL OR o.created_by = $2))
            + (SELECT COUNT(*) FROM payments p JOIN sales_orders o ON o.id = p.order_id WHERE p.customer_id = $1 AND o.status = 'confirmed' AND ($2::int IS NULL OR o.created_by = $2)) AS total`,
      [customerId, ownerId],
    ),
  ]);
  const customer = await pool.query('SELECT id FROM customers WHERE id = $1', [customerId]);
  if (!customer.rowCount) throw httpError('Customer not found', 404);
  return { items: ledger.rows, page, limit, total: Number(count.rows[0].total) };
}

module.exports = { create, createWithClient, list, customerLedger };
