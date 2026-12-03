const { pool } = require('../db/pool');
const ApiError = require('../utils/apiError');
const auditLogService = require('./auditLog.service');
const notificationService = require('./notification.service');
const { withTransaction } = require('./transaction');

const userRoles = ['sales_officer', 'manager', 'warehouse_officer', 'hr_officer', 'employee', 'transporter'];
const userStatuses = ['pending', 'active', 'rejected', 'disabled'];
const userColumns = `id, employee_id, full_name AS name, email, phone, role, status,
  signup_note, manager_id, rejection_reason, created_at, approved_at`;

function httpError(message, status) {
  return new ApiError(message, status);
}

async function listUsers({ status, role, search, page, limit }) {
  const offset = (page - 1) * limit;
  const searchTerm = search ? `%${search}%` : null;
  const values = [status ?? null, role ?? null, searchTerm, limit, offset];
  const where = `WHERE ($1::text IS NULL OR u.status = $1)
    AND ($2::user_role IS NULL OR u.role = $2)
    AND ($3::text IS NULL OR u.full_name ILIKE $3 OR u.email ILIKE $3
      OR u.employee_id ILIKE $3 OR u.phone ILIKE $3)`;
  const [rows, count] = await Promise.all([
    pool.query(
      `SELECT ${userColumns} FROM users u ${where}
       ORDER BY u.created_at DESC, u.id DESC LIMIT $4 OFFSET $5`,
      values,
    ),
    pool.query(`SELECT COUNT(*)::int AS total FROM users u ${where}`, values.slice(0, 3)),
  ]);
  return { items: rows.rows, page, limit, total: count.rows[0].total };
}

async function getUser(id) {
  const result = await pool.query(`SELECT ${userColumns} FROM users WHERE id = $1`, [id]);
  if (!result.rowCount) throw httpError('User not found', 404);
  return result.rows[0];
}

async function approveUser(id, { role, manager_id: managerId }, actor, ip) {
  if (!userRoles.includes(role)) throw httpError('Role is not allowed for user approval', 400);
  return withTransaction(async (client) => {
    const found = await client.query(
      'SELECT id, status FROM users WHERE id = $1 FOR UPDATE',
      [id],
    );
    const user = found.rows[0];
    if (!user) throw httpError('User not found', 404);
    if (user.status !== 'pending') throw httpError('Only pending users can be approved', 409);

    if (managerId !== undefined) {
      const manager = await client.query(
        `SELECT id FROM users
         WHERE id = $1 AND role = 'manager' AND status = 'active' AND is_active = TRUE`,
        [managerId],
      );
      if (!manager.rowCount) throw httpError('Manager must be an active manager', 400);
    }

    const updated = await client.query(
      `UPDATE users
       SET role = $2, manager_id = $3, status = 'active',
           approved_by = $4, approved_at = NOW(), status_changed_at = NOW()
       WHERE id = $1
       RETURNING id, employee_id, full_name AS name, email, phone, role, status,
                 signup_note, manager_id, rejection_reason, created_at, approved_at`,
      [id, role, managerId ?? null, actor.id],
    );
    const approvedUser = updated.rows[0];
    await notificationService.createWithClient(
      client,
      approvedUser.id,
      'Sign-up request approved',
      'Your account has been approved and is ready to use.',
    );
    await auditLogService.write(client, {
      actorId: actor.id,
      entityType: 'user',
      entityId: approvedUser.id,
      action: 'user.approve',
      oldStatus: 'pending',
      newStatus: 'active',
      metadata: { role: approvedUser.role, employee_id: approvedUser.employee_id },
      ip,
    });
    return approvedUser;
  });
}

async function rejectUser(id, reason, actor, ip) {
  return withTransaction(async (client) => {
    const found = await client.query(
      'SELECT id, status FROM users WHERE id = $1 FOR UPDATE',
      [id],
    );
    const user = found.rows[0];
    if (!user) throw httpError('User not found', 404);
    if (user.status !== 'pending') throw httpError('Only pending users can be rejected', 409);

    const updated = await client.query(
      `UPDATE users
       SET status = 'rejected', rejection_reason = $2, status_changed_at = NOW()
       WHERE id = $1
       RETURNING id, employee_id, full_name AS name, email, phone, role, status,
                 signup_note, manager_id, rejection_reason, created_at, approved_at`,
      [id, reason],
    );
    await auditLogService.write(client, {
      actorId: actor.id,
      entityType: 'user',
      entityId: id,
      action: 'user.reject',
      oldStatus: 'pending',
      newStatus: 'rejected',
      metadata: { reason },
      ip,
    });
    return updated.rows[0];
  });
}

async function updateUser(id, input, actor, ip) {
  return withTransaction(async (client) => {
    const found = await client.query(
      `SELECT ${userColumns} FROM users WHERE id = $1 FOR UPDATE`,
      [id],
    );
    const user = found.rows[0];
    if (!user) throw httpError('User not found', 404);
    if (!['active', 'disabled'].includes(user.status)) {
      throw httpError('Only active or disabled users can be updated', 409);
    }

    const nextRole = input.role ?? user.role;
    const nextStatus = input.status ?? user.status;
    const roleChanged = nextRole !== user.role;
    const statusChanged = nextStatus !== user.status;
    if (user.role === 'admin' && (roleChanged || statusChanged)) {
      throw httpError('Admin roles and statuses cannot be changed here', 409);
    }
    if (Number(user.id) === Number(actor.id) && (roleChanged || nextStatus === 'disabled')) {
      throw httpError('You cannot disable or demote your own account', 409);
    }

    if (!roleChanged && !statusChanged) return user;

    const updated = await client.query(
      `UPDATE users
       SET role = $2, status = $3,
           status_changed_at = CASE WHEN status IS DISTINCT FROM $3 THEN NOW() ELSE status_changed_at END
       WHERE id = $1
       RETURNING id, employee_id, full_name AS name, email, phone, role, status,
                 signup_note, manager_id, rejection_reason, created_at, approved_at`,
      [id, nextRole, nextStatus],
    );
    const after = updated.rows[0];
    if (roleChanged) {
      await auditLogService.write(client, {
        actorId: actor.id,
        entityType: 'user',
        entityId: id,
        action: 'user.update_role',
        oldStatus: user.status,
        newStatus: after.status,
        metadata: { before: { role: user.role, status: user.status }, after: { role: after.role, status: after.status } },
        ip,
      });
    }
    if (statusChanged) {
      await auditLogService.write(client, {
        actorId: actor.id,
        entityType: 'user',
        entityId: id,
        action: nextStatus === 'disabled' ? 'user.disable' : 'user.enable',
        oldStatus: user.status,
        newStatus: after.status,
        metadata: { before: { role: user.role, status: user.status }, after: { role: after.role, status: after.status } },
        ip,
      });
    }
    return after;
  });
}

async function listAuditLogs({ action, actorId, from, to, page, limit }) {
  const offset = (page - 1) * limit;
  const values = [action ?? null, actorId ?? null, from ?? null, to ?? null, limit, offset];
  const where = `WHERE ($1::text IS NULL OR l.action = $1)
    AND ($2::int IS NULL OR l.actor_id = $2)
    AND ($3::date IS NULL OR l.created_at >= $3::date)
    AND ($4::date IS NULL OR l.created_at < ($4::date + INTERVAL '1 day'))`;
  const [rows, count] = await Promise.all([
    pool.query(
      `SELECT l.id, l.actor_id, u.full_name AS actor_name, u.employee_id AS actor_employee_id,
              l.action, l.entity_type, l.entity_id::text AS entity_id,
              l.old_status, l.new_status, l.metadata, l.ip, l.created_at
       FROM audit_logs l LEFT JOIN users u ON u.id = l.actor_id
       ${where}
       ORDER BY l.created_at DESC, l.id DESC LIMIT $5 OFFSET $6`,
      values,
    ),
    pool.query(`SELECT COUNT(*)::int AS total FROM audit_logs l ${where}`, values.slice(0, 4)),
  ]);
  return { items: rows.rows, page, limit, total: count.rows[0].total };
}

module.exports = {
  listUsers,
  getUser,
  approveUser,
  rejectUser,
  updateUser,
  listAuditLogs,
  userRoles,
  userStatuses,
};
