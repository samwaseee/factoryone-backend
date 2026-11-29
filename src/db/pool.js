const { types } = require('pg');
types.setTypeParser(1082, (value) => value);

const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 8,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 20_000,
});

pool.on('error', (error) => {
  console.error('Unexpected database pool error:', error.message);
});

module.exports = { pool };
