const { pool } = require('../db/pool');
const approval = require('./approval/approval.service');

async function create(input, requesterId) {
  return approval.withTransaction(async (client) => {
    if (input.from_warehouse_id === input.to_warehouse_id) {
      throw approval.httpError('Source and destination warehouses must differ', 400);
    }
    const warehouseIds = [input.from_warehouse_id, input.to_warehouse_id];
    const warehouses = await client.query('SELECT id, is_active FROM warehouses WHERE id = ANY($1::int[])', [warehouseIds]);
    if (warehouses.rowCount !== 2) throw approval.httpError('Warehouse not found', 404);
    if (warehouses.rows.some((warehouse) => !warehouse.is_active)) {
      throw approval.httpError('Both warehouses must be active', 409);
    }
    const productIds = input.items.map((item) => item.product_id);
    if (new Set(productIds).size !== productIds.length) throw approval.httpError('Products must be unique', 400);
    const products = await client.query('SELECT id, is_active FROM products WHERE id = ANY($1::int[])', [productIds]);
    if (products.rowCount !== productIds.length) throw approval.httpError('Product not found', 404);
    if (products.rows.some((product) => !product.is_active)) {
      throw approval.httpError('All products must be active', 409);
    }
    const stock = await client.query(
      `SELECT product_id, quantity::numeric(14,3)::text AS quantity
       FROM warehouse_stock
       WHERE warehouse_id = $1 AND product_id = ANY($2::int[])
       ORDER BY product_id FOR UPDATE`,
      [input.from_warehouse_id, productIds],
    );
    const shortages = await client.query(
      `SELECT requested_items.product_id, p.name AS product_name,
              requested_items.quantity::numeric(14,3)::text AS requested,
              COALESCE(ws.quantity, 0)::numeric(14,3)::text AS available
       FROM UNNEST($2::int[], $3::numeric[]) AS requested_items(product_id, quantity)
       JOIN products p ON p.id = requested_items.product_id
       LEFT JOIN warehouse_stock ws
         ON ws.warehouse_id = $1 AND ws.product_id = requested_items.product_id
       WHERE requested_items.quantity > COALESCE(ws.quantity, 0)
       ORDER BY requested_items.product_id`,
      [input.from_warehouse_id, productIds, input.items.map((item) => item.quantity)],
    );
    if (shortages.rowCount) {
      throw approval.httpError('Insufficient stock for stock transfer', 409, { shortages: shortages.rows });
    }
    const inserted = await client.query(
      `INSERT INTO stock_transfers (from_warehouse_id, to_warehouse_id, note, requested_by)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [input.from_warehouse_id, input.to_warehouse_id, input.note ?? null, requesterId],
    );
    const transfer = inserted.rows[0];
    for (const item of input.items) {
      await client.query(
        'INSERT INTO stock_transfer_items (transfer_id, product_id, quantity) VALUES ($1, $2, $3)',
        [transfer.id, item.product_id, item.quantity],
      );
    }
    const submittedApproval = await approval.submit({
      type: 'stock_transfer', referenceId: transfer.id, requesterId, client,
    });
    await client.query(
      `INSERT INTO audit_logs (actor_id, entity_type, entity_id, action, old_status, new_status, metadata)
       VALUES ($1, 'stock_transfer', $2, 'submitted', NULL, 'pending', $3)`,
      [requesterId, transfer.id, JSON.stringify({ transfer_no: transfer.transfer_no, approval_id: submittedApproval.id })],
    );
    return { ...transfer, approval_id: submittedApproval.id };
  });
}

async function list({ page, limit, status, actor }) {
  const offset = (page - 1) * limit;
  const requesterId = actor.role === 'warehouse_officer' ? actor.id : null;
  const values = [status ?? null, requesterId, limit, offset];
  const [rows, count] = await Promise.all([
    pool.query(
      `SELECT t.*, source.name AS from_warehouse_name, destination.name AS to_warehouse_name,
              u.full_name AS requester_name,
              (SELECT COUNT(*)::int FROM stock_transfer_items i WHERE i.transfer_id = t.id) AS item_count
       FROM stock_transfers t
       JOIN warehouses source ON source.id = t.from_warehouse_id
       JOIN warehouses destination ON destination.id = t.to_warehouse_id
       JOIN users u ON u.id = t.requested_by
       WHERE ($1::request_status IS NULL OR t.status = $1)
         AND ($2::int IS NULL OR t.requested_by = $2)
       ORDER BY t.created_at DESC, t.id DESC LIMIT $3 OFFSET $4`, values,
    ),
    pool.query(
      `SELECT COUNT(*)::int AS total FROM stock_transfers t
       WHERE ($1::request_status IS NULL OR t.status = $1)
         AND ($2::int IS NULL OR t.requested_by = $2)`, values.slice(0, 2),
    ),
  ]);
  return { items: rows.rows, page, limit, total: count.rows[0].total };
}

async function detail(id, actor) {
  const result = await pool.query(
    `SELECT t.*, source.name AS from_warehouse_name, destination.name AS to_warehouse_name,
            requester.full_name AS requester_name, a.id AS approval_id, a.status AS approval_status,
            a.comment AS approval_comment, a.decided_at AS approval_decided_at,
            approver.full_name AS approver_name
     FROM stock_transfers t
     JOIN warehouses source ON source.id = t.from_warehouse_id
     JOIN warehouses destination ON destination.id = t.to_warehouse_id
     JOIN users requester ON requester.id = t.requested_by
     LEFT JOIN approval_requests a ON a.type = 'stock_transfer' AND a.reference_id = t.id
     LEFT JOIN users approver ON approver.id = a.approver_id
     WHERE t.id = $1`,
    [id],
  );
  const transfer = result.rows[0];
  if (!transfer) throw approval.httpError('Stock transfer not found', 404);
  if (actor.role === 'warehouse_officer' && Number(transfer.requested_by) !== Number(actor.id)) {
    throw approval.httpError('Forbidden', 403);
  }
  const [items, history] = await Promise.all([
    pool.query(
      `SELECT i.product_id, p.name AS product_name, p.sku, p.unit,
              i.quantity::numeric(14,3)::text AS quantity
       FROM stock_transfer_items i JOIN products p ON p.id = i.product_id
       WHERE i.transfer_id = $1 ORDER BY i.id`, [id],
    ),
    pool.query(
      `SELECT h.id, h.actor_id, u.full_name AS actor_name, h.action, h.comment, h.created_at
       FROM approval_history h JOIN users u ON u.id = h.actor_id
       WHERE h.approval_id = $1 ORDER BY h.created_at, h.id`, [transfer.approval_id],
    ),
  ]);
  return {
    ...transfer,
    items: items.rows,
    approval: {
      id: transfer.approval_id,
      approver_name: transfer.approver_name,
      status: transfer.approval_status,
      comment: transfer.approval_comment,
      decided_at: transfer.approval_decided_at,
      history: history.rows,
    },
  };
}

async function cancel(id, actorId) {
  return approval.withTransaction(async (client) => {
    const approvalResult = await client.query(
      `SELECT * FROM approval_requests
       WHERE type = 'stock_transfer' AND reference_id = $1 FOR UPDATE`, [id],
    );
    const transferResult = await client.query('SELECT * FROM stock_transfers WHERE id = $1 FOR UPDATE', [id]);
    const transfer = transferResult.rows[0];
    if (!transfer) throw approval.httpError('Stock transfer not found', 404);
    if (Number(transfer.requested_by) !== Number(actorId)) throw approval.httpError('Forbidden', 403);
    const linkedApproval = approvalResult.rows[0];
    if (transfer.status !== 'pending' || !linkedApproval || linkedApproval.status !== 'pending') {
      throw approval.httpError('Only pending stock transfers can be cancelled', 409);
    }
    const cancelled = await client.query(
      "UPDATE stock_transfers SET status = 'cancelled', decided_at = NOW() WHERE id = $1 RETURNING *", [id],
    );
    await client.query("UPDATE approval_requests SET status = 'cancelled', decided_at = NOW() WHERE id = $1", [linkedApproval.id]);
    await client.query(
      "INSERT INTO approval_history (approval_id, actor_id, action) VALUES ($1, $2, 'cancelled')",
      [linkedApproval.id, actorId],
    );
    await client.query(
      `INSERT INTO audit_logs (actor_id, entity_type, entity_id, action, old_status, new_status, metadata)
       VALUES ($1, 'approval', $2, 'cancelled', 'pending', 'cancelled', $3)`,
      [actorId, linkedApproval.id, JSON.stringify({ type: 'stock_transfer', reference_id: id })],
    );
    await client.query(
      `INSERT INTO audit_logs (actor_id, entity_type, entity_id, action, old_status, new_status, metadata)
       VALUES ($1, 'stock_transfer', $2, 'cancelled', 'pending', 'cancelled', $3)`,
      [actorId, id, JSON.stringify({ transfer_no: transfer.transfer_no })],
    );
    return cancelled.rows[0];
  });
}

module.exports = { create, list, detail, cancel };
