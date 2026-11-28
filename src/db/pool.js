const { types } = require('pg');
types.setTypeParser(1082, (value) => value);

const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
});

pool.on('error', (error) => {
  console.error('Unexpected database pool error:', error);
});

module.exports = { pool };
