const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const { pool } = require('../db/pool');
const auditLogService = require('./auditLog.service');
const notificationService = require('./notification.service');
const { withTransaction } = require('./transaction');

const demoRoles = ['sales_officer', 'warehouse_officer', 'manager', 'admin'];

function createError(message, status, code) {
  const error = new Error(message);
  error.status = status;
  if (code) error.apiCode = code;
  return error;
}

function getJwtSecret() {
  if (!process.env.JWT_SECRET) {
    throw createError('JWT_SECRET is not configured', 500);
  }
  return process.env.JWT_SECRET;
}

function toPublicUser(row) {
  return {
    id: row.id,
    employee_id: row.employee_id ?? null,
    name: row.full_name,
    email: row.email,
    role: row.role,
    is_active: row.is_active,
    phone: row.phone,
    designation: row.designation,
    department_id: row.department_id,
    manager_id: row.manager_id,
    ...(Object.hasOwn(row, 'department_name')
      ? {
          department_name: row.department_name,
          manager_name: row.manager_name,
        }
      : {}),
  };
}

async function writeLoginAudit(action, identifier, userId, ip) {
  await withTransaction((client) => auditLogService.write(client, {
    actorId: userId ?? null,
    entityType: 'auth',
    entityId: userId ?? 0,
    action,
    metadata: { identifier },
    ip: ip ?? null,
  }));
}

async function login(identifier, password, ip) {
  const result = await pool.query(
    `SELECT
       u.id,
       u.full_name,
       u.email,
       u.employee_id,
       u.password_hash,
       u.role,
       u.is_active,
       u.status,
       u.phone,
       u.designation,
       u.department_id,
       u.manager_id
     FROM users u
     WHERE LOWER(u.email) = LOWER($1) OR LOWER(u.employee_id) = LOWER($1)
     ORDER BY CASE WHEN LOWER(u.email) = LOWER($1) THEN 0 ELSE 1 END
     LIMIT 1`,
    [identifier],
  );
  const user = result.rows[0];
  if (!user || !user.is_active) {
    await writeLoginAudit('auth.login_failed', identifier, user?.id, ip);
    throw createError('Invalid email or password', 401);
  }

  const passwordMatches = await bcrypt.compare(password, user.password_hash);
  if (!passwordMatches) {
    await writeLoginAudit('auth.login_failed', identifier, user.id, ip);
    throw createError('Invalid email or password', 401);
  }

  const blockedStatuses = {
    pending: ['Account is awaiting admin approval', 'ACCOUNT_PENDING'],
    rejected: ['Account registration was rejected', 'ACCOUNT_REJECTED'],
    disabled: ['Account is disabled', 'ACCOUNT_DISABLED'],
  };
  if (user.status !== 'active') {
    const [message, code] = blockedStatuses[user.status]
      ?? ['Account is not active', 'ACCOUNT_DISABLED'];
    await writeLoginAudit('auth.login_failed', identifier, user.id, ip);
    throw createError(message, 403, code);
  }

  const token = jwt.sign(
    { id: user.id, role: user.role },
    getJwtSecret(),
    { expiresIn: process.env.JWT_EXPIRES_IN || '8h', algorithm: 'HS256' },
  );

  await writeLoginAudit('auth.login', identifier, user.id, ip);
  return { token, user: toPublicUser(user) };
}

async function register(input, { ip } = {}) {
  const passwordHash = await bcrypt.hash(input.password, 10);
  return withTransaction(async (client) => {
    const existing = await client.query(
      'SELECT id FROM users WHERE LOWER(email) = $1 LIMIT 1',
      [input.email],
    );
    if (existing.rowCount) return false;

    const inserted = await client.query(
      `INSERT INTO users (full_name, email, password_hash, role, phone, signup_note, status)
       VALUES ($1, $2, $3, 'employee', $4, $5, 'pending')
       ON CONFLICT (email) DO NOTHING
       RETURNING id`,
      [input.name, input.email, passwordHash, input.phone ?? null, input.note ?? null],
    );
    const user = inserted.rows[0];
    if (!user) return false;

    const admins = await client.query(
      `SELECT id FROM users
       WHERE role = 'admin' AND status = 'active' AND is_active = TRUE
       ORDER BY id`,
    );
    for (const admin of admins.rows) {
      await notificationService.createWithClient(
        client,
        admin.id,
        'New sign-up request',
        `${input.name} has requested an account.`,
      );
    }

    await auditLogService.write(client, {
      entityType: 'user',
      entityId: user.id,
      action: 'user.register',
      metadata: { email: input.email },
      ip: ip ?? null,
    });
    return true;
  });
}

async function getProfile(userId) {
  const result = await pool.query(
    `SELECT
       u.id,
       u.full_name,
       u.email,
       u.employee_id,
       u.role,
       u.is_active,
       u.status,
       u.phone,
       u.designation,
       u.department_id,
       u.manager_id,
       d.name AS department_name,
       manager.full_name AS manager_name
     FROM users u
     LEFT JOIN departments d ON d.id = u.department_id
     LEFT JOIN users manager ON manager.id = u.manager_id
     WHERE u.id = $1`,
    [userId],
  );
  const user = result.rows[0];
  if (!user || !user.is_active || user.status !== 'active') {
    throw createError('User not found', 404);
  }

  return toPublicUser(user);
}

async function getDemoAccounts() {
  if (process.env.ENABLE_DEMO_ACCOUNTS !== 'true') {
    throw createError('Route not found', 404);
  }

  const result = await pool.query(
    `SELECT full_name, email, employee_id, role
     FROM users
     WHERE role = ANY($1::user_role[]) AND is_active = TRUE AND status = 'active'
     ORDER BY email`,
    [demoRoles],
  );

  return result.rows.map((user) => ({
    email: user.email,
    employee_id: user.employee_id,
    name: user.full_name,
    role: user.role,
  }));
}

module.exports = { login, register, getProfile, getDemoAccounts };
