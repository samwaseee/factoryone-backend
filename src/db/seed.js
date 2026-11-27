require('dotenv').config();

const fs = require('node:fs/promises');
const path = require('node:path');
const { pool } = require('./pool');

const seedsDirectory = path.join(__dirname, 'seeds');

async function seed() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_seeds (
      name TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  const files = (await fs.readdir(seedsDirectory))
    .filter((file) => file.endsWith('.sql'))
    .sort();

  for (const file of files) {
    const result = await pool.query(
      'SELECT 1 FROM schema_seeds WHERE name = $1',
      [file],
    );
    if (result.rowCount > 0) {
      continue;
    }

    const sql = await fs.readFile(path.join(seedsDirectory, file), 'utf8');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('INSERT INTO schema_seeds (name) VALUES ($1)', [file]);
      await client.query('COMMIT');
      console.log(`Applied seed: ${file}`);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}

seed()
  .catch((error) => {
    console.error('Database seeding failed:', error);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
