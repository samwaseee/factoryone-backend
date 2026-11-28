const { pool } = require('../db/pool');
const approval = require('./approval/approval.service');

async function createLeave(userId, input) {
  return approval.withTransaction(async (client) => {
    await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
    const overlap = await client.query(
      `SELECT id FROM leave_requests
       WHERE user_id = $1 AND status IN ('pending', 'approved')
         AND from_date <= $3 AND to_date >= $2 LIMIT 1`,
      [userId, input.from_date, input.to_date],
    );
    if (overlap.rowCount) throw approval.httpError('Leave dates overlap a pending or approved request', 409);
    const inserted = await client.query(
      `INSERT INTO leave_requests (user_id, type, from_date, to_date, reason)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [userId, input.type, input.from_date, input.to_date, input.reason],
    );
    const leave = inserted.rows[0];
    await approval.submit({ type: 'leave', referenceId: leave.id, requesterId: userId, client });
    await client.query(
      `INSERT INTO audit_logs (actor_id, entity_type, entity_id, action, old_status, new_status, metadata)
       VALUES ($1, 'leave', $2, 'submitted', NULL, 'pending', $3)`,
      [userId, leave.id, JSON.stringify({ type: leave.type, from_date: leave.from_date, to_date: leave.to_date })],
    );
    return leave;
  });
}

async function getMine(userId) {
  const result = await pool.query(
    `SELECT id, type, from_date, to_date, reason, status, created_at
     FROM leave_requests WHERE user_id = $1 ORDER BY created_at DESC, id DESC`,
    [userId],
  );
  return result.rows;
}

async function cancelLeave(userId, leaveId) {
  return approval.withTransaction(async (client) => {
    const result = await client.query('SELECT * FROM leave_requests WHERE id = $1 FOR UPDATE', [leaveId]);
    const leave = result.rows[0];
    if (!leave) throw approval.httpError('Leave request not found', 404);
    if (Number(leave.user_id) !== Number(userId)) throw approval.httpError('Forbidden', 403);
    if (leave.status !== 'pending') throw approval.httpError('Only pending leave can be cancelled', 409);
    await client.query("UPDATE leave_requests SET status = 'cancelled' WHERE id = $1", [leaveId]);
    await client.query("UPDATE approval_requests SET status = 'cancelled', decided_at = NOW() WHERE type = 'leave' AND reference_id = $1 AND status = 'pending'", [leaveId]);
    await client.query("INSERT INTO audit_logs (actor_id, entity_type, entity_id, action, old_status, new_status, metadata) VALUES ($1, 'leave', $2, 'cancelled', 'pending', 'cancelled', '{}'::jsonb)", [userId, leaveId]);
    return { ...leave, status: 'cancelled' };
  });
}

module.exports = { createLeave, getMine, cancelLeave };
