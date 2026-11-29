const { pool } = require('../../db/pool');
const ApiError = require('../../utils/apiError');
const handlers = require('./handlers');

function httpError(message, status, details) {
  return new ApiError(message, status, details);
}

async function withTransaction(work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function resolveDefaultApprover(client, requester) {
  const requesterId = requester.id;
  let candidateId = requester.manager_id;
  if (requester.role === 'hr_officer') {
    const admin = await client.query("SELECT id FROM users WHERE role = 'admin' AND is_active = TRUE AND id <> $1 ORDER BY id LIMIT 1", [requesterId]);
    candidateId = admin.rows[0]?.id;
  } else if (candidateId == null) {
    const hr = await client.query("SELECT id FROM users WHERE role = 'hr_officer' AND is_active = TRUE AND id <> $1 ORDER BY id LIMIT 1", [requesterId]);
    candidateId = hr.rows[0]?.id;
  } else {
    const manager = await client.query('SELECT id FROM users WHERE id = $1 AND is_active = TRUE AND id <> $2', [candidateId, requesterId]);
    candidateId = manager.rows[0]?.id;
    if (candidateId == null) {
      const hr = await client.query("SELECT id FROM users WHERE role = 'hr_officer' AND is_active = TRUE AND id <> $1 ORDER BY id LIMIT 1", [requesterId]);
      candidateId = hr.rows[0]?.id;
    }
  }
  if (candidateId == null) {
    const admin = await client.query("SELECT id FROM users WHERE role = 'admin' AND is_active = TRUE AND id <> $1 ORDER BY id LIMIT 1", [requesterId]);
    candidateId = admin.rows[0]?.id;
  }
  if (!candidateId || Number(candidateId) === Number(requesterId)) throw httpError('No eligible approver is available', 409);
  return candidateId;
}

async function submit({ type, referenceId, requesterId, client: transactionClient }) {
  if (!handlers[type]) throw httpError('Unsupported approval type', 400);
  const work = async (client) => {
    const requesterResult = await client.query(
      'SELECT id, role, manager_id FROM users WHERE id = $1 AND is_active = TRUE',
      [requesterId],
    );
    const requester = requesterResult.rows[0];
    if (!requester) throw httpError('Requester not found', 404);
    const handler = handlers[type];
    const approverId = handler.resolveApprover
      ? await handler.resolveApprover({ client, requester })
      : await resolveDefaultApprover(client, requester);
    const inserted = await client.query(
      `INSERT INTO approval_requests (type, reference_id, requester_id, approver_id, status)
       VALUES ($1, $2, $3, $4, 'pending') RETURNING *`,
      [type, referenceId, requesterId, approverId],
    );
    const approval = inserted.rows[0];
    await client.query("INSERT INTO approval_history (approval_id, actor_id, action) VALUES ($1, $2, 'submitted')", [approval.id, requesterId]);
    await client.query(
      `INSERT INTO audit_logs (actor_id, entity_type, entity_id, action, old_status, new_status, metadata)
       VALUES ($1, 'approval', $2, 'submitted', NULL, 'pending', $3)`,
      [requesterId, approval.id, JSON.stringify({ type, reference_id: referenceId })],
    );
    const title = handler.notificationTitles?.requested ?? 'Approval requested';
    const noun = handler.notificationNoun ?? type.replaceAll('_', ' ');
    const body = `A ${noun} request requires your decision.`;
    await client.query('INSERT INTO notifications (user_id, title, body) VALUES ($1, $2, $3)', [approverId, title, body]);
    return approval;
  };
  return transactionClient ? work(transactionClient) : withTransaction(work);
}

async function decide({ approvalId, actor, decision, comment }) {
  if (!['approved', 'rejected'].includes(decision)) throw httpError('Invalid decision', 400);
  if (decision === 'rejected' && !comment?.trim()) throw httpError('A comment is required when rejecting', 400);
  return withTransaction(async (client) => {
    const found = await client.query('SELECT * FROM approval_requests WHERE id = $1 FOR UPDATE', [approvalId]);
    const approval = found.rows[0];
    if (!approval) throw httpError('Approval not found', 404);
    if (Number(approval.requester_id) === Number(actor.id)) throw httpError('You cannot decide your own request', 409);
    if (Number(approval.approver_id) !== Number(actor.id) && actor.role !== 'admin') throw httpError('Forbidden', 403);
    if (approval.status !== 'pending') throw httpError('Approval is no longer pending', 409);
    const handler = handlers[approval.type];
    if (!handler) throw httpError('Unsupported approval type', 409);
    const oldStatus = approval.status;
    const update = await client.query(
      `UPDATE approval_requests SET status = $1, comment = $2, decided_at = NOW() WHERE id = $3 AND status = 'pending' RETURNING *`,
      [decision, comment?.trim() || null, approvalId],
    );
    if (!update.rowCount) throw httpError('Approval is no longer pending', 409);
    if (decision === 'approved') await handler.onApproved(client, approval.reference_id, { approval, actor });
    else await handler.onRejected(client, approval.reference_id, { approval, actor });
    await client.query('INSERT INTO approval_history (approval_id, actor_id, action, comment) VALUES ($1, $2, $3, $4)', [approvalId, actor.id, decision, comment?.trim() || null]);
    await client.query(
      `INSERT INTO audit_logs (actor_id, entity_type, entity_id, action, old_status, new_status, metadata)
       VALUES ($1, 'approval', $2, 'decided', $3, $4, $5)`,
      [actor.id, approvalId, oldStatus, decision, JSON.stringify({ comment: comment?.trim() || null, type: approval.type, reference_id: approval.reference_id })],
    );
    const title = handler.notificationTitles?.[decision] ?? `Request ${decision}`;
    const noun = handler.notificationNoun ?? approval.type.replaceAll('_', ' ');
    const body = comment?.trim() || `Your ${noun} request was ${decision}.`;
    await client.query('INSERT INTO notifications (user_id, title, body) VALUES ($1, $2, $3)', [approval.requester_id, title, body]);
    return update.rows[0];
  });
}

module.exports = { submit, decide, withTransaction, httpError };
