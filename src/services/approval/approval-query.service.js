const { pool } = require('../../db/pool');
const handlers = require('./handlers');
const { httpError } = require('./approval.service');

async function pending(userId) {
  const result = await pool.query(
    `SELECT a.*, u.full_name AS requester_name
     FROM approval_requests a JOIN users u ON u.id = a.requester_id
     WHERE a.approver_id = $1 AND a.status = 'pending'
     ORDER BY a.created_at DESC, a.id DESC`,
    [userId],
  );
  return Promise.all(result.rows.map(async (row) => ({
    ...row,
    requester_name: row.requester_name,
    description: handlers[row.type] ? await handlers[row.type].describe(pool, row.reference_id) : 'Request',
  })));
}

async function history(userId) {
  const result = await pool.query(
    `SELECT a.*, u.full_name AS requester_name
     FROM approval_requests a JOIN users u ON u.id = a.requester_id
     JOIN approval_history h ON h.approval_id = a.id
     WHERE h.actor_id = $1 AND h.action IN ('approved', 'rejected')
     ORDER BY a.decided_at DESC, a.id DESC`,
    [userId],
  );
  return result.rows;
}

async function detail(approvalId, actor) {
  const result = await pool.query(
    `SELECT a.*, requester.full_name AS requester_name, approver.full_name AS approver_name
     FROM approval_requests a
     JOIN users requester ON requester.id = a.requester_id
     LEFT JOIN users approver ON approver.id = a.approver_id
     WHERE a.id = $1`,
    [approvalId],
  );
  const row = result.rows[0];
  if (!row) throw httpError('Approval not found', 404);
  if (actor.role !== 'admin' && actor.role !== 'hr_officer'
      && Number(actor.id) !== Number(row.requester_id)
      && Number(actor.id) !== Number(row.approver_id)) throw httpError('Forbidden', 403);
  const trail = await pool.query(
    `SELECT h.id, h.actor_id, u.full_name AS actor_name, h.action, h.comment, h.created_at
     FROM approval_history h JOIN users u ON u.id = h.actor_id
     WHERE h.approval_id = $1 ORDER BY h.created_at, h.id`,
    [approvalId],
  );
  return { ...row, description: handlers[row.type] ? await handlers[row.type].describe(pool, row.reference_id) : 'Request', history: trail.rows };
}

module.exports = { pending, history, detail };
