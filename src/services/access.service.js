const { pool } = require('../db/pool');

async function canAccessUser(requester, targetUserId) {
  if (!requester || !requester.id) {
    return false;
  }

  if (requester.role === 'admin' || requester.role === 'hr_officer') {
    return true;
  }

  const targetId = Number(targetUserId);
  if (!Number.isInteger(targetId) || targetId <= 0) {
    return false;
  }
  if (Number(requester.id) === targetId) {
    return true;
  }

  const result = await pool.query(
    'SELECT 1 FROM users WHERE id = $1 AND manager_id = $2',
    [targetId, requester.id],
  );
  return result.rowCount > 0;
}

module.exports = { canAccessUser };
