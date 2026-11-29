const ApiError = require('../../../utils/apiError');
const httpError = (message, status, details) => new ApiError(message, status, details);

async function resolveApprover({ client, requester }) {
  const managers = await client.query(
    `SELECT u.id
     FROM users u
     LEFT JOIN (
       SELECT approver_id, COUNT(*)::int AS pending_count
       FROM approval_requests WHERE status = 'pending' GROUP BY approver_id
     ) pending ON pending.approver_id = u.id
     WHERE u.role = 'manager' AND u.is_active = TRUE AND u.id <> $1
     ORDER BY COALESCE(pending.pending_count, 0), u.id LIMIT 1`,
    [requester.id],
  );
  if (managers.rowCount) return managers.rows[0].id;
  const admins = await client.query(
    "SELECT id FROM users WHERE role = 'admin' AND is_active = TRUE AND id <> $1 ORDER BY id LIMIT 1",
    [requester.id],
  );
  if (!admins.rowCount) throw httpError('No eligible approver is available', 409);
  return admins.rows[0].id;
}

async function onApproved(client, referenceId, { actor }) {
  const transferResult = await client.query('SELECT * FROM stock_transfers WHERE id = $1 FOR UPDATE', [referenceId]);
  const transfer = transferResult.rows[0];
  if (!transfer) throw httpError('Stock transfer not found', 404);
  if (transfer.status !== 'pending') throw httpError('Stock transfer is no longer pending', 409);

  const itemResult = await client.query(
    `SELECT i.product_id, i.quantity::numeric(14,3)::text AS quantity, p.name AS product_name
     FROM stock_transfer_items i JOIN products p ON p.id = i.product_id
     WHERE i.transfer_id = $1 ORDER BY i.product_id`,
    [referenceId],
  );
  const items = itemResult.rows;
  const productIds = items.map((item) => item.product_id);

  await client.query(
    `INSERT INTO warehouse_stock (warehouse_id, product_id, quantity)
     SELECT warehouses.warehouse_id, products.product_id, 0
     FROM unnest($1::int[]) AS warehouses(warehouse_id)
     CROSS JOIN unnest($2::int[]) AS products(product_id)
     ORDER BY warehouses.warehouse_id, products.product_id
     ON CONFLICT (warehouse_id, product_id) DO NOTHING`,
    [[transfer.from_warehouse_id, transfer.to_warehouse_id], productIds],
  );
  const locked = await client.query(
    `SELECT warehouse_id, product_id, quantity::numeric(14,3)::text AS quantity
     FROM warehouse_stock
     WHERE warehouse_id = ANY($1::int[]) AND product_id = ANY($2::int[])
     ORDER BY warehouse_id, product_id FOR UPDATE`,
    [[transfer.from_warehouse_id, transfer.to_warehouse_id], productIds],
  );
  const shortageResult = await client.query(
    `SELECT i.product_id, p.name AS product_name,
            i.quantity::numeric(14,3)::text AS requested,
            COALESCE(ws.quantity, 0)::numeric(14,3)::text AS available
     FROM stock_transfer_items i
     JOIN products p ON p.id = i.product_id
     LEFT JOIN warehouse_stock ws
       ON ws.warehouse_id = $2 AND ws.product_id = i.product_id
     WHERE i.transfer_id = $1 AND i.quantity > COALESCE(ws.quantity, 0)
     ORDER BY i.product_id`,
    [referenceId, transfer.from_warehouse_id],
  );
  if (shortageResult.rowCount) {
    throw httpError('Insufficient stock for stock transfer', 409, { shortages: shortageResult.rows });
  }

  for (const item of items) {
    const source = await client.query(
      `UPDATE warehouse_stock SET quantity = quantity - $3::numeric, updated_at = NOW()
       WHERE warehouse_id = $1 AND product_id = $2 RETURNING quantity::numeric(14,3)::text AS quantity`,
      [transfer.from_warehouse_id, item.product_id, item.quantity],
    );
    const destination = await client.query(
      `UPDATE warehouse_stock SET quantity = quantity + $3::numeric, updated_at = NOW()
       WHERE warehouse_id = $1 AND product_id = $2 RETURNING quantity::numeric(14,3)::text AS quantity`,
      [transfer.to_warehouse_id, item.product_id, item.quantity],
    );
    const note = `Stock transfer ${transfer.transfer_no}`;
    await client.query(
      `INSERT INTO stock_movements
         (warehouse_id, product_id, movement_type, quantity_change, balance_after, reference_type, reference_id, note, created_by)
       VALUES ($1, $2, 'transfer_out', -$3::numeric, $4::numeric, 'stock_transfer', $5, $6, $7)`,
      [transfer.from_warehouse_id, item.product_id, item.quantity, source.rows[0].quantity, referenceId, note, actor.id],
    );
    await client.query(
      `INSERT INTO stock_movements
         (warehouse_id, product_id, movement_type, quantity_change, balance_after, reference_type, reference_id, note, created_by)
       VALUES ($1, $2, 'transfer_in', $3::numeric, $4::numeric, 'stock_transfer', $5, $6, $7)`,
      [transfer.to_warehouse_id, item.product_id, item.quantity, destination.rows[0].quantity, referenceId, note, actor.id],
    );
  }
  await client.query("UPDATE stock_transfers SET status = 'approved', decided_at = NOW() WHERE id = $1", [referenceId]);
  await client.query(
    `INSERT INTO audit_logs (actor_id, entity_type, entity_id, action, old_status, new_status, metadata)
     VALUES ($1, 'stock_transfer', $2, 'approved', 'pending', 'approved', $3)`,
    [actor.id, referenceId, JSON.stringify({ transfer_no: transfer.transfer_no })],
  );
}

async function onRejected(client, referenceId, { actor }) {
  const result = await client.query(
    `UPDATE stock_transfers SET status = 'rejected', decided_at = NOW()
     WHERE id = $1 AND status = 'pending' RETURNING transfer_no`,
    [referenceId],
  );
  if (!result.rowCount) throw httpError('Stock transfer is no longer pending', 409);
  await client.query(
    `INSERT INTO audit_logs (actor_id, entity_type, entity_id, action, old_status, new_status, metadata)
     VALUES ($1, 'stock_transfer', $2, 'rejected', 'pending', 'rejected', $3)`,
    [actor.id, referenceId, JSON.stringify({ transfer_no: result.rows[0].transfer_no })],
  );
}

async function describe(client, referenceId) {
  const result = await client.query(
    `SELECT t.transfer_no, source.name AS from_warehouse, destination.name AS to_warehouse,
            (SELECT COUNT(*)::int FROM stock_transfer_items i WHERE i.transfer_id = t.id) AS item_count
     FROM stock_transfers t
     JOIN warehouses source ON source.id = t.from_warehouse_id
     JOIN warehouses destination ON destination.id = t.to_warehouse_id
     WHERE t.id = $1`,
    [referenceId],
  );
  const row = result.rows[0];
  return row ? `Transfer ${row.transfer_no}: ${row.from_warehouse} -> ${row.to_warehouse} (${row.item_count} ${row.item_count === 1 ? 'item' : 'items'})` : 'Stock transfer';
}

module.exports = {
  resolveApprover,
  onApproved,
  onRejected,
  describe,
  notificationTitles: {
    requested: 'Stock transfer approval requested',
    approved: 'Stock transfer approved',
    rejected: 'Stock transfer rejected',
  },
  notificationNoun: 'stock transfer',
};
