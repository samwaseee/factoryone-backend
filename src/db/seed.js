require('dotenv').config();

const bcrypt = require('bcrypt');
const { pool } = require('./pool');

const demoPassword = 'Demo@123';
const demoUsers = [
  { fullName: 'Demo Manager', email: 'manager@factoryone.com', role: 'manager', department: 'Production' },
  { fullName: 'Demo Employee', email: 'employee@factoryone.com', role: 'employee', department: 'Production', manager: 'manager@factoryone.com' },
  { fullName: 'Demo HR Officer', email: 'hr_officer@factoryone.com', role: 'hr_officer', department: 'Production' },
  { fullName: 'Demo Warehouse Officer', email: 'warehouse_officer@factoryone.com', role: 'warehouse_officer', department: 'Logistics' },
  { fullName: 'Demo Sales Officer', email: 'sales_officer@factoryone.com', role: 'sales_officer', department: 'Logistics' },
  { fullName: 'Demo Transporter', email: 'transporter@factoryone.com', role: 'transporter', department: 'Logistics' },
  { fullName: 'Demo Admin', email: 'admin@factoryone.com', role: 'admin', department: 'Production' },
  { fullName: 'Demo Employee 2', email: 'employee2@factoryone.com', role: 'employee', department: 'Production', manager: 'manager@factoryone.com' },
  { fullName: 'Demo Employee 3', email: 'employee3@factoryone.com', role: 'employee', department: 'Production', manager: 'manager@factoryone.com' },
  { fullName: 'Demo Employee 4', email: 'employee4@factoryone.com', role: 'employee', department: 'Production', manager: 'manager@factoryone.com' },
];

async function seed() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`
      TRUNCATE TABLE
        audit_logs,
        approval_steps,
        attendance,
        approval_requests,
        users,
        shifts,
        departments
      RESTART IDENTITY
    `);

    await client.query(
      'INSERT INTO departments (name) VALUES ($1), ($2)',
      ['Production', 'Logistics'],
    );
    await client.query(
      'INSERT INTO shifts (name) VALUES ($1), ($2), ($3)',
      ['Morning', 'Evening', 'Night'],
    );

    const passwordHash = await bcrypt.hash(demoPassword, 10);
    for (const user of demoUsers) {
      await client.query(
        `INSERT INTO users (full_name, email, password_hash, role, department_id, manager_id)
         VALUES (
           $1,
           $2,
           $3,
           $4,
           (SELECT id FROM departments WHERE name = $5),
           (SELECT id FROM users WHERE email = $6)
         )`,
        [
          user.fullName,
          user.email,
          passwordHash,
          user.role,
          user.department,
          user.manager || null,
        ],
      );
    }

    await client.query('COMMIT');
    console.log('Seeded demo credentials (password: Demo@123):');
    for (const user of demoUsers) {
      console.log(`${user.role}: ${user.email} / ${demoPassword}`);
    }
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

seed()
  .catch((error) => {
    console.error('Database seeding failed:', error);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
