const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const { pool } = require('../db/pool');

const demoEmails = [
  'admin@factoryone.com',
  'employee@factoryone.com',
  'employee2@factoryone.com',
  'employee3@factoryone.com',
  'employee4@factoryone.com',
  'hr_officer@factoryone.com',
  'manager@factoryone.com',
  'sales_officer@factoryone.com',
  'transporter@factoryone.com',
  'warehouse_officer@factoryone.com',
];

function createError(message, status) {
  const error = new Error(message);
  error.status = status;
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

async function login(email, password) {
  const result = await pool.query(
    `SELECT
       u.id,
       u.full_name,
       u.email,
       u.password_hash,
       u.role,
       u.is_active,
       u.phone,
       u.designation,
       u.department_id,
       u.manager_id
     FROM users u
     WHERE u.email = $1`,
    [email],
  );
  const user = result.rows[0];
  if (!user || !user.is_active) {
    throw createError('Invalid email or password', 401);
  }

  const passwordMatches = await bcrypt.compare(password, user.password_hash);
  if (!passwordMatches) {
    throw createError('Invalid email or password', 401);
  }

  const token = jwt.sign(
    { id: user.id, role: user.role },
    getJwtSecret(),
    { expiresIn: process.env.JWT_EXPIRES_IN || '8h' },
  );

  return { token, user: toPublicUser(user) };
}

async function getProfile(userId) {
  const result = await pool.query(
    `SELECT
       u.id,
       u.full_name,
       u.email,
       u.role,
       u.is_active,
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
  if (!user || !user.is_active) {
    throw createError('User not found', 404);
  }

  return toPublicUser(user);
}

async function getDemoAccounts() {
  if (process.env.ENABLE_DEMO_ACCOUNTS !== 'true') {
    throw createError('Route not found', 404);
  }

  const result = await pool.query(
    `SELECT full_name, email, role
     FROM users
     WHERE email = ANY($1::text[]) AND is_active = TRUE
     ORDER BY email`,
    [demoEmails],
  );

  return result.rows.map((user) => ({
    email: user.email,
    name: user.full_name,
    role: user.role,
  }));
}

module.exports = { login, getProfile, getDemoAccounts };
