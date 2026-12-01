const { pool } = require('../db/pool');
const { createHash } = require('node:crypto');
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
  if (!input.request_id) return withTransaction((client) => createWithClient(client, orderId, input, actor));
  const requestHash = hashRequest('order_payment', orderId, input);
  return withTransaction(async (client) => {
    const replay = await reserveIdempotencyKey(client, actor.id, input.request_id, requestHash);
    if (replay) return replay;
    const data = await createWithClient(client, orderId, input, actor);
    await saveIdempotencyResponse(client, actor.id, input.request_id, data);
    return data;
  });
}

function hashRequest(operation, resourceId, input) {
  const resourceField = operation === 'customer_receipt' ? 'customer_id' : 'order_id';
  const canonicalFields = { operation };
  canonicalFields[resourceField] = Number(resourceId);
  canonicalFields.amount = input.amount;
  canonicalFields.method = input.method;
  canonicalFields.reference = input.reference ?? null;
  if (operation === 'customer_receipt') canonicalFields.note = input.note ?? null;
  const canonical = JSON.stringify(canonicalFields);
  return createHash('sha256').update(canonical).digest('hex');
}

async function reserveIdempotencyKey(client, userId, requestId, requestHash) {
  const inserted = await client.query(
    `INSERT INTO idempotency_keys (user_id, request_id, request_hash)
     VALUES ($1, $2, $3) ON CONFLICT (user_id, request_id) DO NOTHING
     RETURNING request_id`,
    [userId, requestId, requestHash],
  );
  if (inserted.rowCount) return null;
  const existing = await client.query(
    'SELECT request_hash, response FROM idempotency_keys WHERE user_id = $1 AND request_id = $2',
    [userId, requestId],
  );
  if (existing.rows[0].request_hash !== requestHash) {
    throw httpError('request_id already used for a different request', 409);
  }
  if (existing.rows[0].response === null) {
    throw httpError('Idempotency key exists but has no completed response; manual reconciliation is required', 409);
  }
  return existing.rows[0].response;
}

async function saveIdempotencyResponse(client, userId, requestId, response) {
  await client.query(
    'UPDATE idempotency_keys SET response = $3::jsonb WHERE user_id = $1 AND request_id = $2',
    [userId, requestId, JSON.stringify(response)],
  );
}

async function openOrders(customerId, actor) {
  const ownerId = actor.role === 'sales_officer' ? actor.id : null;
  const customer = await pool.query('SELECT id FROM customers WHERE id = $1', [customerId]);
  if (!customer.rowCount) throw httpError('Customer not found', 404);
  const result = await pool.query(
    `WITH balances AS (
       SELECT o.id, o.order_no, o.confirmed_at, o.total_amount,
              COALESCE(SUM(p.amount), 0) AS paid_amount,
              o.total_amount - COALESCE(SUM(p.amount), 0) AS outstanding_amount
       FROM sales_orders o LEFT JOIN payments p ON p.order_id = o.id
       WHERE o.customer_id = $1 AND o.status = 'confirmed'
         AND ($2::int IS NULL OR o.created_by = $2)
       GROUP BY o.id
     ), open_orders AS (
       SELECT * FROM balances WHERE outstanding_amount > 0
     )
     SELECT id, order_no, confirmed_at,
            total_amount::numeric(14,2)::text AS total_amount,
            paid_amount::numeric(14,2)::text AS paid_amount,
            outstanding_amount::numeric(14,2)::text AS outstanding_amount,
            SUM(outstanding_amount) OVER ()::numeric(14,2)::text AS total_outstanding
     FROM open_orders ORDER BY confirmed_at ASC, id ASC`,
    [customerId, ownerId],
  );
  return {
    items: result.rows.map(({ total_outstanding, ...item }) => item),
    total_outstanding: result.rows[0]?.total_outstanding ?? '0.00',
  };
}

async function createReceipt(customerId, input, actor) {
  return withTransaction(async (client) => {
    const requestHash = input.request_id ? hashRequest('customer_receipt', customerId, input) : null;
    if (input.request_id) {
      const replay = await reserveIdempotencyKey(client, actor.id, input.request_id, requestHash);
      if (replay) return replay;
    }
    const lockedCustomer = await client.query('SELECT id FROM customers WHERE id = $1 FOR UPDATE', [customerId]);
    if (!lockedCustomer.rowCount) throw httpError('Customer not found', 404);

    const ownerId = actor.role === 'sales_officer' ? actor.id : null;
    const lockedOrders = await client.query(
      `SELECT id FROM sales_orders
       WHERE customer_id = $1 AND status = 'confirmed'
         AND ($2::int IS NULL OR created_by = $2)
       ORDER BY id FOR UPDATE`,
      [customerId, ownerId],
    );
    const orderIds = lockedOrders.rows.map((order) => order.id);
    const allocationResult = await client.query(
      `WITH order_balances AS (
         SELECT o.id, o.order_no, o.confirmed_at, o.total_amount,
                COALESCE(SUM(p.amount), 0) AS paid_before,
                o.total_amount - COALESCE(SUM(p.amount), 0) AS outstanding
         FROM sales_orders o LEFT JOIN payments p ON p.order_id = o.id
         WHERE o.id = ANY($1::int[]) AND o.status = 'confirmed'
         GROUP BY o.id
       ), open_orders AS (
         SELECT * FROM order_balances WHERE outstanding > 0
       ), running AS (
         SELECT *,
                SUM(outstanding) OVER (
                  ORDER BY confirmed_at, id
                  ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
                ) AS running_before,
                SUM(outstanding) OVER () AS open_balance
         FROM open_orders
       ), allocations AS (
         SELECT *, GREATEST(0::numeric,
                  LEAST(outstanding, $2::numeric - COALESCE(running_before, 0))) AS applied
         FROM running
       )
       SELECT id AS order_id, order_no,
              applied::numeric(14,2)::text AS applied,
              (paid_before + applied)::numeric(14,2)::text AS order_paid_after,
              (outstanding - applied)::numeric(14,2)::text AS order_outstanding_after,
              open_balance::numeric(14,2)::text AS open_balance,
              $2::numeric(14,2)::text AS requested
       FROM allocations ORDER BY confirmed_at ASC, id ASC`,
      [orderIds, input.amount],
    );
    const openBalance = allocationResult.rows[0]?.open_balance ?? '0.00';
    const requested = allocationResult.rows[0]?.requested ?? (await client.query(
      'SELECT $1::numeric(14,2)::text AS requested', [input.amount],
    )).rows[0].requested;
    const comparison = await client.query('SELECT $1::numeric > $2::numeric AS exceeds', [input.amount, openBalance]);
    if (comparison.rows[0].exceeds) {
      throw httpError('Receipt exceeds the open balance', 409, { open_balance: openBalance, requested });
    }

    const receiptResult = await client.query(
      `INSERT INTO payment_receipts (customer_id, amount, method, reference, note, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, receipt_no, customer_id, amount::numeric(14,2)::text AS amount,
                 method, reference, created_at`,
      [customerId, input.amount, input.method, input.reference ?? null, input.note ?? null, actor.id],
    );
    const receipt = receiptResult.rows[0];
    const allocations = [];
    for (const allocation of allocationResult.rows) {
      if (allocation.applied === '0.00') continue;
      await client.query(
        `INSERT INTO payments (order_id, customer_id, amount, method, reference, received_by, receipt_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [allocation.order_id, customerId, allocation.applied, input.method, input.reference ?? null, actor.id, receipt.id],
      );
      allocations.push({
        order_id: allocation.order_id,
        order_no: allocation.order_no,
        applied: allocation.applied,
        order_paid_after: allocation.order_paid_after,
        order_outstanding_after: allocation.order_outstanding_after,
      });
    }
    await client.query(
      `INSERT INTO audit_logs (actor_id, entity_type, entity_id, action, metadata)
       VALUES ($1, 'payment_receipt', $2, 'received', $3)`,
      [actor.id, receipt.id, JSON.stringify({ receipt_no: receipt.receipt_no, allocations })],
    );
    const outstanding = await client.query(
      `WITH balances AS (
         SELECT o.id, o.created_by, o.total_amount - COALESCE(SUM(p.amount), 0) AS outstanding
         FROM sales_orders o LEFT JOIN payments p ON p.order_id = o.id
         WHERE o.customer_id = $1 AND o.status = 'confirmed'
         GROUP BY o.id
       )
       SELECT COALESCE(SUM(outstanding), 0)::numeric(14,2)::text AS customer_outstanding_after
       FROM balances WHERE ($2::int IS NULL OR created_by = $2)`,
      [customerId, ownerId],
    );
    const response = {
      receipt,
      allocations,
      customer_outstanding_after: outstanding.rows[0].customer_outstanding_after,
    };
    if (input.request_id) await saveIdempotencyResponse(client, actor.id, input.request_id, response);
    return response;
  });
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
      `SELECT p.*, pr.receipt_no, c.name AS customer_name, o.order_no, u.full_name AS received_by_name
       FROM payments p JOIN customers c ON c.id = p.customer_id JOIN sales_orders o ON o.id = p.order_id
       JOIN users u ON u.id = p.received_by LEFT JOIN payment_receipts pr ON pr.id = p.receipt_id ${where}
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
                o.order_no AS reference, o.total_amount::numeric(14,2)::text AS amount, NULL::text AS receipt_no,
                o.total_amount AS debit, 0::numeric AS credit
         FROM sales_orders o WHERE o.customer_id = $1 AND o.status = 'confirmed' AND ($2::int IS NULL OR o.created_by = $2)
         UNION ALL
         SELECT p.received_at, 2, p.id, 'payment', p.reference, p.amount::numeric(14,2)::text,
                pr.receipt_no, 0::numeric, p.amount
         FROM payments p JOIN sales_orders o ON o.id = p.order_id
         LEFT JOIN payment_receipts pr ON pr.id = p.receipt_id
         WHERE p.customer_id = $1 AND o.status = 'confirmed' AND ($2::int IS NULL OR o.created_by = $2)
       ), running AS (
         SELECT *, SUM(debit - credit) OVER (ORDER BY occurred_at, event_order, event_id ROWS UNBOUNDED PRECEDING)::numeric(14,2)::text AS balance
         FROM events
       )
       SELECT occurred_at, event_type, event_id, reference, amount, receipt_no, balance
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

module.exports = { create, createWithClient, openOrders, createReceipt, list, customerLedger };
