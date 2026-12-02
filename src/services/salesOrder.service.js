const { pool } = require('../db/pool');
const { httpError } = require('./approval/approval.service');
const { withTransaction } = require('./transaction');
const paymentService = require('./payment.service');

async function create({ customer_id, warehouse_id, items, note }, actor) {
  return withTransaction(async (client) => {
    const customer = await client.query('SELECT id FROM customers WHERE id = $1 AND is_active = TRUE', [customer_id]);
    const warehouse = await client.query('SELECT id FROM warehouses WHERE id = $1 AND is_active = TRUE', [warehouse_id]);
    if (!customer.rowCount || !warehouse.rowCount) throw httpError('Customer or warehouse not found', 404);
    const orderResult = await client.query(
      `INSERT INTO sales_orders (customer_id, warehouse_id, note, created_by)
       VALUES ($1, $2, $3, $4) RETURNING *`, [customer_id, warehouse_id, note ?? null, actor.id],
    );
    const order = orderResult.rows[0];
    for (const item of items) {
      const inserted = await client.query(
        `INSERT INTO sales_order_items (order_id, product_id, quantity, unit_price, line_total)
         SELECT $1, p.id, $3::numeric, p.unit_price,
                ROUND($3::numeric * p.unit_price, 2)
         FROM products p WHERE p.id = $2 AND p.is_active = TRUE
         RETURNING id`, [order.id, item.product_id, item.quantity],
      );
      if (!inserted.rowCount) throw httpError(`Product ${item.product_id} not found`, 404);
    }
    const total = await client.query(
      `UPDATE sales_orders SET total_amount = (SELECT COALESCE(SUM(line_total), 0) FROM sales_order_items WHERE order_id = $1)
       WHERE id = $1 RETURNING *`, [order.id],
    );
    return total.rows[0];
  });
}

async function list({ page, limit, status, customerId, mine, search, payment, actor }) {
  const offset = (page - 1) * limit;
  const ownerId = actor.role === 'sales_officer' || mine ? actor.id : null;
  const values = [status ?? null, customerId ?? null, ownerId, search ?? null, payment ?? 'all', limit, offset];
  const [items, count] = await Promise.all([
    pool.query(
      `WITH order_payments AS (
         SELECT order_id, SUM(amount) AS paid_amount
         FROM payments
         GROUP BY order_id
       )
       SELECT o.*, o.total_amount::numeric(14,2)::text AS total_amount,
         c.name AS customer_name, w.name AS warehouse_name,
         COALESCE(op.paid_amount, 0)::numeric(14,2)::text AS paid_amount,
         (o.total_amount - COALESCE(op.paid_amount, 0))::numeric(14,2)::text AS outstanding_amount
       FROM sales_orders o JOIN customers c ON c.id = o.customer_id JOIN warehouses w ON w.id = o.warehouse_id
       LEFT JOIN order_payments op ON op.order_id = o.id
       WHERE ($1::sales_order_status IS NULL OR o.status = $1)
         AND ($2::int IS NULL OR o.customer_id = $2) AND ($3::int IS NULL OR o.created_by = $3)
         AND ($4::text IS NULL OR o.order_no ILIKE '%' || $4 || '%' OR c.name ILIKE '%' || $4 || '%')
         AND ($5::text = 'all'
           OR ($5 = 'unpaid' AND o.status = 'confirmed' AND o.total_amount - COALESCE(op.paid_amount, 0) > 0)
           OR ($5 = 'paid' AND o.status = 'confirmed' AND o.total_amount - COALESCE(op.paid_amount, 0) = 0))
       ORDER BY o.created_at DESC, o.id DESC LIMIT $6 OFFSET $7`, values,
    ),
    pool.query(
      `WITH order_payments AS (
         SELECT order_id, SUM(amount) AS paid_amount
         FROM payments
         GROUP BY order_id
       )
       SELECT COUNT(*)::int AS total FROM sales_orders o
       JOIN customers c ON c.id = o.customer_id
       LEFT JOIN order_payments op ON op.order_id = o.id
       WHERE ($1::sales_order_status IS NULL OR o.status = $1)
         AND ($2::int IS NULL OR o.customer_id = $2) AND ($3::int IS NULL OR o.created_by = $3)
         AND ($4::text IS NULL OR o.order_no ILIKE '%' || $4 || '%' OR c.name ILIKE '%' || $4 || '%')
         AND ($5::text = 'all'
           OR ($5 = 'unpaid' AND o.status = 'confirmed' AND o.total_amount - COALESCE(op.paid_amount, 0) > 0)
           OR ($5 = 'paid' AND o.status = 'confirmed' AND o.total_amount - COALESCE(op.paid_amount, 0) = 0))`,
      values.slice(0, 5),
    ),
  ]);
  return { items: items.rows, page, limit, total: count.rows[0].total };
}

async function detail(id, actor) {
  const result = await pool.query(
    `SELECT o.*, c.name AS customer_name, w.name AS warehouse_name,
       COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.order_id = o.id), 0)::numeric(14,2)::text AS paid_amount,
       (o.total_amount - COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.order_id = o.id), 0))::numeric(14,2)::text AS outstanding_amount
     FROM sales_orders o JOIN customers c ON c.id = o.customer_id JOIN warehouses w ON w.id = o.warehouse_id
     WHERE o.id = $1`, [id],
  );
  const order = result.rows[0];
  if (!order) throw httpError('Sales order not found', 404);
  if (actor.role === 'sales_officer' && Number(order.created_by) !== Number(actor.id)) throw httpError('Forbidden', 403);
  const [items, payments] = await Promise.all([
    pool.query('SELECT soi.*, p.sku, p.name AS product_name, p.unit FROM sales_order_items soi JOIN products p ON p.id = soi.product_id WHERE soi.order_id = $1 ORDER BY soi.id', [id]),
    pool.query('SELECT id, amount, method, reference, received_at, received_by FROM payments WHERE order_id = $1 ORDER BY received_at, id', [id]),
  ]);
  return { ...order, items: items.rows, payments: payments.rows };
}

async function confirm(id, actor, input = {}) {
  return withTransaction(async (client) => {
    const found = await client.query('SELECT * FROM sales_orders WHERE id = $1 FOR UPDATE', [id]);
    const order = found.rows[0];
    if (!order) throw httpError('Sales order not found', 404);
    if (actor.role === 'sales_officer' && Number(order.created_by) !== Number(actor.id)) throw httpError('Forbidden', 403);
    if (order.status !== 'draft') throw httpError('Sales order is not a draft', 409);

    if (input.initial_payment && Number(input.initial_payment.amount) > Number(order.total_amount)) {
      throw httpError('Initial payment exceeds the sales order total', 409);
    }

    await client.query('SELECT credit_limit FROM customers WHERE id = $1 FOR UPDATE', [order.customer_id]);
    const credit = await client.query(
      `WITH order_balances AS (
         SELECT o.id, o.customer_id, o.total_amount - COALESCE(SUM(p.amount), 0) AS outstanding
         FROM sales_orders o LEFT JOIN payments p ON p.order_id = o.id
         WHERE o.status = 'confirmed'
         GROUP BY o.id, o.customer_id, o.total_amount
       ), customer_balances AS (
         SELECT customer_id, SUM(outstanding) AS outstanding
         FROM order_balances GROUP BY customer_id
       )
       SELECT c.credit_limit::text AS credit_limit,
         COALESCE(cb.outstanding, 0)::numeric(14,2)::text AS outstanding,
         $2::numeric(14,2)::text AS order_total,
         (COALESCE(cb.outstanding, 0) + $2::numeric - $3::numeric > c.credit_limit) AS exceeds
       FROM customers c LEFT JOIN customer_balances cb ON cb.customer_id = c.id
       WHERE c.id = $1`, [order.customer_id, order.total_amount, input.initial_payment?.amount ?? 0],
    );
    if (credit.rows[0].exceeds) {
      const details = {
        credit_limit: credit.rows[0].credit_limit, outstanding: credit.rows[0].outstanding,
        order_total: credit.rows[0].order_total,
      };
      if (input.initial_payment) details.initial_payment = input.initial_payment.amount;
      throw Object.assign(httpError('Customer credit limit would be exceeded', 409), { details });
    }

    const itemRows = await client.query('SELECT product_id, quantity FROM sales_order_items WHERE order_id = $1 ORDER BY product_id', [id]);
    const productIds = itemRows.rows.map((item) => item.product_id);
    await client.query(
      'SELECT product_id FROM warehouse_stock WHERE warehouse_id = $1 AND product_id = ANY($2::int[]) ORDER BY product_id FOR UPDATE',
      [order.warehouse_id, productIds],
    );
    const shortages = await client.query(
      `SELECT soi.product_id, p.name AS product_name, soi.quantity::text AS requested,
              COALESCE(ws.quantity, 0)::text AS available
       FROM sales_order_items soi JOIN products p ON p.id = soi.product_id
       LEFT JOIN warehouse_stock ws ON ws.product_id = soi.product_id AND ws.warehouse_id = $2
       WHERE soi.order_id = $1 AND COALESCE(ws.quantity, 0) < soi.quantity
       ORDER BY soi.product_id`, [id, order.warehouse_id],
    );
    if (shortages.rowCount) throw Object.assign(httpError('Insufficient stock for sales order', 409), { details: { shortages: shortages.rows } });

    for (const item of itemRows.rows) {
      const updated = await client.query(
        'UPDATE warehouse_stock SET quantity = quantity - $3::numeric, updated_at = NOW() WHERE warehouse_id = $1 AND product_id = $2 RETURNING quantity',
        [order.warehouse_id, item.product_id, item.quantity],
      );
      await client.query(
        `INSERT INTO stock_movements (warehouse_id, product_id, movement_type, quantity_change, balance_after, reference_type, reference_id, note, created_by)
         VALUES ($1, $2, 'sale', -$3::numeric, $4, 'sales_order', $5, 'Sales order confirmed', $6)`,
        [order.warehouse_id, item.product_id, item.quantity, updated.rows[0].quantity, id, actor.id],
      );
    }
    const updatedOrder = await client.query("UPDATE sales_orders SET status = 'confirmed', confirmed_at = NOW() WHERE id = $1 RETURNING *", [id]);
    if (input.initial_payment) {
      await paymentService.createWithClient(client, id, input.initial_payment, actor, updatedOrder.rows[0]);
    }
    const totalsResult = await client.query(
      `SELECT COALESCE(SUM(p.amount), 0)::numeric(14,2)::text AS paid_amount,
              (o.total_amount - COALESCE(SUM(p.amount), 0))::numeric(14,2)::text AS outstanding_amount
       FROM sales_orders o LEFT JOIN payments p ON p.order_id = o.id WHERE o.id = $1 GROUP BY o.id`, [id],
    );
    await client.query(
      `INSERT INTO audit_logs (actor_id, entity_type, entity_id, action, old_status, new_status, metadata)
       VALUES ($1, 'sales_order', $2, 'confirmed', 'draft', 'confirmed', $3)`,
      [actor.id, id, JSON.stringify({ order_no: order.order_no })],
    );
    return { ...updatedOrder.rows[0], ...totalsResult.rows[0] };
  });
}

async function cancel(id, actor) {
  return withTransaction(async (client) => {
    const found = await client.query('SELECT * FROM sales_orders WHERE id = $1 FOR UPDATE', [id]);
    const order = found.rows[0];
    if (!order) throw httpError('Sales order not found', 404);
    if (actor.role === 'sales_officer' && Number(order.created_by) !== Number(actor.id)) throw httpError('Forbidden', 403);
    if (order.status === 'cancelled') throw httpError('Sales order is already cancelled', 409);
    if (order.status === 'confirmed') {
      const paid = await client.query('SELECT COALESCE(SUM(amount), 0)::numeric(14,2)::text AS paid FROM payments WHERE order_id = $1', [id]);
      if (paid.rows[0].paid !== '0.00' && paid.rows[0].paid !== '0') throw httpError('A paid sales order cannot be cancelled', 409);
      const items = await client.query('SELECT product_id, quantity FROM sales_order_items WHERE order_id = $1 ORDER BY product_id', [id]);
      const productIds = items.rows.map((item) => item.product_id);
      await client.query('SELECT product_id FROM warehouse_stock WHERE warehouse_id = $1 AND product_id = ANY($2::int[]) ORDER BY product_id FOR UPDATE', [order.warehouse_id, productIds]);
      for (const item of items.rows) {
        const restored = await client.query(
          'UPDATE warehouse_stock SET quantity = quantity + $3::numeric, updated_at = NOW() WHERE warehouse_id = $1 AND product_id = $2 RETURNING quantity',
          [order.warehouse_id, item.product_id, item.quantity],
        );
        if (!restored.rowCount) throw httpError('Warehouse stock balance is missing', 409);
        await client.query(
          `INSERT INTO stock_movements (warehouse_id, product_id, movement_type, quantity_change, balance_after, reference_type, reference_id, note, created_by)
           VALUES ($1, $2, 'sale_cancel', $3, $4, 'sales_order', $5, 'Sales order cancelled', $6)`,
          [order.warehouse_id, item.product_id, item.quantity, restored.rows[0].quantity, id, actor.id],
        );
      }
    } else if (order.status !== 'draft') throw httpError('Sales order cannot be cancelled', 409);
    const updated = await client.query("UPDATE sales_orders SET status = 'cancelled', cancelled_at = NOW() WHERE id = $1 RETURNING *", [id]);
    await client.query(
      `INSERT INTO audit_logs (actor_id, entity_type, entity_id, action, old_status, new_status, metadata)
       VALUES ($1, 'sales_order', $2, 'cancelled', $3, 'cancelled', $4)`,
      [actor.id, id, order.status, JSON.stringify({ order_no: order.order_no })],
    );
    return updated.rows[0];
  });
}

module.exports = { create, list, detail, confirm, cancel };
