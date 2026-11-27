const { pool } = require('../db/pool');

async function checkDatabaseHealth() {
  try {
    await pool.query('SELECT 1');
  } catch (cause) {
    const error = new Error('Database connection check failed', { cause });
    error.status = 503;
    throw error;
  }
}

module.exports = { checkDatabaseHealth };
