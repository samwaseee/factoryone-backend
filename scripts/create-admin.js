require('dotenv').config();

const bcrypt = require('bcrypt');
const { pool } = require('../src/db/pool');

async function createAdmin() {
  const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD;
  if (!email || !/^\S+@\S+\.\S+$/.test(email)) {
    throw new Error('Set ADMIN_EMAIL to a valid email address.');
  }
  if (!password || password.length < 12) {
    throw new Error('Set ADMIN_PASSWORD to a password of at least 12 characters.');
  }

  const passwordHash = await bcrypt.hash(password, 10);
  const result = await pool.query(
    `INSERT INTO users (full_name, email, password_hash, role, is_active)
     VALUES ($1, $2, $3, 'admin', TRUE)
     ON CONFLICT (email) DO UPDATE SET
       password_hash = EXCLUDED.password_hash,
       role = 'admin',
       is_active = TRUE
     RETURNING id, email, employee_id, role`,
    [email.split('@')[0], email, passwordHash],
  );
  console.log(`Admin account ready: ${result.rows[0].email} (${result.rows[0].employee_id}, id ${result.rows[0].id})`);
}

createAdmin()
  .catch((error) => {
    console.error(`Admin account setup failed: ${error.message}`);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
