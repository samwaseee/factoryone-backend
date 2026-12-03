const jwt = require('jsonwebtoken');
const { pool } = require('../db/pool');
const asyncHandler = require('../utils/asyncHandler');

function createUnauthorizedError() {
  const error = new Error('Authentication required');
  error.status = 401;
  return error;
}

function getJwtSecret() {
  if (!process.env.JWT_SECRET) {
    const error = new Error('JWT_SECRET is not configured');
    error.status = 500;
    throw error;
  }
  return process.env.JWT_SECRET;
}

const authenticate = asyncHandler(async (req, res, next) => {
  const authorization = req.get('authorization') || '';
  const match = authorization.match(/^Bearer\s+(\S+)$/i);
  if (!match) {
    return next(createUnauthorizedError());
  }

  let payload;
  try {
    payload = jwt.verify(match[1], getJwtSecret(), { algorithms: ['HS256'] });
  } catch (error) {
    if (
      error instanceof jwt.JsonWebTokenError
      || error instanceof jwt.NotBeforeError
    ) {
      return next(createUnauthorizedError());
    }
    throw error;
  }

  if (!payload || !Number.isInteger(payload.id) || typeof payload.role !== 'string') {
    return next(createUnauthorizedError());
  }

  const result = await pool.query(
    `SELECT id, full_name, email, employee_id, role, is_active, status, phone, designation, department_id, manager_id
     FROM users
     WHERE id = $1`,
    [payload.id],
  );
  const user = result.rows[0];
  if (!user || !user.is_active || user.status !== 'active') {
    return next(createUnauthorizedError());
  }

  req.user = {
    id: user.id,
    name: user.full_name,
    email: user.email,
    employee_id: user.employee_id,
    role: user.role,
    is_active: user.is_active,
    phone: user.phone,
    designation: user.designation,
    department_id: user.department_id,
    manager_id: user.manager_id,
  };
  return next();
});

module.exports = authenticate;
