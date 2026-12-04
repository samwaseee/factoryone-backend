const { pool } = require('../db/pool');
const ApiError = require('../utils/apiError');
const auditLogService = require('./auditLog.service');
const notificationService = require('./notification.service');
const { withTransaction } = require('./transaction');

const userRoles = ['sales_officer', 'manager', 'warehouse_officer', 'hr_officer', 'employee', 'transporter'];
const userStatuses = ['pending', 'active', 'rejected', 'disabled'];
const userColumns = `id, employee_id, full_name AS name, email, phone, role, status,
  signup_note, manager_id, rejection_reason, created_at, approved_at`;

function formatAuditSummary(action, metadata) {
  if (!action.startsWith('user.') || !metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return null;
  }

  const allowedFields = [
    ['role', 50],
    ['employee_id', 32],
    ['reason', 300],
  ];
  const entries = allowedFields
    .filter(([key]) => typeof metadata[key] === 'string')
    .map(([key, maxLength]) => `${key}: ${metadata[key].slice(0, maxLength)}`);
  return entries.length ? entries.join('; ') : null;
}

function httpError(message, status) {
  return new ApiError(message, status);
}

async function overview(asOf = new Date()) {
  const [userResult, activityResult, failedLoginsResult, auditResult] = await Promise.all([
    pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'active')::int AS active,
         COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
         COUNT(*) FILTER (WHERE status = 'rejected')::int AS rejected,
         COUNT(*) FILTER (WHERE status = 'disabled')::int AS disabled,
         COALESCE((
           SELECT json_object_agg(role, role_count)
           FROM (
             SELECT role, COUNT(*)::int AS role_count
             FROM users
             WHERE status = 'active'
             GROUP BY role
           ) active_roles
         ), '{}'::json) AS active_by_role,
         COALESCE((
           SELECT json_agg(row_to_json(pending_users))
           FROM (
             SELECT id, full_name AS name, created_at, LEFT(signup_note, 120) AS signup_note
             FROM users
             WHERE status = 'pending'
             ORDER BY created_at DESC, id DESC
             LIMIT 3
           ) pending_users
         ), '[]'::json) AS pending_preview
       FROM users`,
    ),
    pool.query(
      `WITH bounds AS (
         SELECT date_trunc('day', $1::timestamptz AT TIME ZONE 'Asia/Dhaka')
                  AT TIME ZONE 'Asia/Dhaka' AS day_start
       )
       SELECT
         (SELECT COUNT(*)::int FROM audit_logs l
          WHERE l.action = 'auth.login' AND l.created_at >= b.day_start
            AND l.created_at < b.day_start + INTERVAL '1 day') AS logins,
         (SELECT COUNT(*)::int FROM audit_logs l
          WHERE l.action = 'auth.login_failed' AND l.created_at >= b.day_start
            AND l.created_at < b.day_start + INTERVAL '1 day') AS failed_logins,
         (SELECT COUNT(*)::int FROM audit_logs l
          WHERE l.action = 'user.register' AND l.created_at >= b.day_start
            AND l.created_at < b.day_start + INTERVAL '1 day') AS signups,
         (SELECT COUNT(*)::int FROM sales_orders o
          WHERE o.created_at >= b.day_start AND o.created_at < b.day_start + INTERVAL '1 day') AS orders_created,
         (SELECT COUNT(*)::int FROM payments p
          WHERE p.received_at >= b.day_start AND p.received_at < b.day_start + INTERVAL '1 day') AS payments_recorded,
         (SELECT COUNT(*)::int FROM stock_movements sm
          WHERE sm.created_at >= b.day_start AND sm.created_at < b.day_start + INTERVAL '1 day') AS stock_movements
       FROM bounds b`,
      [asOf],
    ),
    pool.query(
      `SELECT COUNT(*)::int AS count
       FROM audit_logs
       WHERE action = 'auth.login_failed'
         AND created_at >= $1::timestamptz - INTERVAL '24 hours'
         AND created_at <= $1::timestamptz`,
      [asOf],
    ),
    pool.query(
      `SELECT l.id, l.action, u.full_name AS actor_name,
              u.employee_id AS actor_employee_id, l.entity_type,
              l.entity_id::text AS entity_id,
              CASE WHEN l.action LIKE 'user.%' THEN l.metadata ELSE NULL END AS metadata,
              l.created_at
       FROM audit_logs l
       LEFT JOIN users u ON u.id = l.actor_id
       ORDER BY l.created_at DESC, l.id DESC
       LIMIT 8`,
    ),
  ]);

  const users = userResult.rows[0];
  const activity = activityResult.rows[0];
  return {
    generated_at: asOf.toISOString(),
    users: {
      active: users.active,
      pending: users.pending,
      rejected: users.rejected,
      disabled: users.disabled,
      active_by_role: users.active_by_role,
    },
    pending_preview: users.pending_preview,
    activity_today: {
      logins: activity.logins,
      failed_logins: activity.failed_logins,
      signups: activity.signups,
      orders_created: activity.orders_created,
      payments_recorded: activity.payments_recorded,
      stock_movements: activity.stock_movements,
    },
    failed_logins_24h: failedLoginsResult.rows[0].count,
    recent_audit: auditResult.rows.map((row) => {
      const isAuthAction = row.action.startsWith('auth.');
      return {
        id: row.id,
        action: row.action,
        actor_name: isAuthAction ? null : row.actor_name,
        actor_employee_id: isAuthAction ? null : row.actor_employee_id,
        entity_type: row.entity_type,
        entity_id: isAuthAction ? null : row.entity_id,
        created_at: row.created_at,
        summary: isAuthAction ? null : formatAuditSummary(row.action, row.metadata),
      };
    }),
  };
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
  overview,
  formatAuditSummary,
  listUsers,
  getUser,
  approveUser,
  rejectUser,
  updateUser,
  listAuditLogs,
  userRoles,
  userStatuses,
};
