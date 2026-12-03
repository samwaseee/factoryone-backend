const { pool } = require('../db/pool');
const { httpError } = require('./approval/approval.service');

async function createWithClient(client, userId, title, body) {
  const result = await client.query(
    `INSERT INTO notifications (user_id, title, body)
     VALUES ($1, $2, $3) RETURNING id, title, body, is_read, created_at`,
    [userId, title, body],
  );
  return result.rows[0];
}

async function list(userId, page, limit) {
  page = Number.isInteger(page) && page > 0 ? page : 1;
  limit = Number.isInteger(limit) ? Math.min(100, Math.max(1, limit)) : 20;
  const offset = (page - 1) * limit;
  const [rows, count] = await Promise.all([
    pool.query(
      `SELECT id, title, body, is_read, created_at FROM notifications
       WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3`,
      [userId, limit, offset],
    ),
    pool.query('SELECT COUNT(*)::int AS total FROM notifications WHERE user_id = $1', [userId]),
  ]);
  return { items: rows.rows, page, limit, total: count.rows[0].total };
}

async function unreadCount(userId) {
  const result = await pool.query('SELECT COUNT(*)::int AS count FROM notifications WHERE user_id = $1 AND is_read = FALSE', [userId]);
  return { count: result.rows[0].count };
}

async function markRead(userId, notificationId) {
  const result = await pool.query(
    'UPDATE notifications SET is_read = TRUE WHERE id = $1 AND user_id = $2 RETURNING id, title, body, is_read, created_at',
    [notificationId, userId],
  );
  if (!result.rowCount) {
    const exists = await pool.query('SELECT 1 FROM notifications WHERE id = $1', [notificationId]);
    if (exists.rowCount) throw httpError('Forbidden', 403);
    throw httpError('Notification not found', 404);
  }
  return result.rows[0];
}

async function markAllRead(userId) {
  const result = await pool.query('UPDATE notifications SET is_read = TRUE WHERE user_id = $1 AND is_read = FALSE', [userId]);
  return { updated: result.rowCount };
}

module.exports = { createWithClient, list, unreadCount, markRead, markAllRead };
