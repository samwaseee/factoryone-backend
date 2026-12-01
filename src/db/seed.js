require('dotenv').config();

const bcrypt = require('bcrypt');
const { pool } = require('./pool');

const seedPassword = process.env.SEED_PASSWORD;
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

function describeTarget() {
  try {
    const url = new URL(process.env.DATABASE_URL);
    return `${url.hostname}/${decodeURIComponent(url.pathname.slice(1))}`;
  } catch {
    return 'an invalid or missing DATABASE_URL';
  }
}

async function seed() {
  if (process.env.ALLOW_SEED !== 'true') {
    throw new Error('Refusing to seed: set ALLOW_SEED=true explicitly to allow truncating the target database.');
  }
  if (typeof seedPassword !== 'string' || seedPassword.length < 12) {
    throw new Error('Refusing to seed: SEED_PASSWORD must be set to at least 12 characters.');
  }
  console.log(`Seed target: ${describeTarget()}`);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`
      TRUNCATE TABLE
        idempotency_keys,
        stock_transfer_items,
        stock_transfers,
        payments,
        payment_receipts,
        sales_order_items,
        sales_orders,
        stock_movements,
        warehouse_stock,
        customers,
        products,
        warehouses,
        audit_logs,
        approval_steps,
        attendance,
        approval_requests,
        approval_history,
        notifications,
        user_shifts,
        leave_requests,
        users,
        shifts,
        departments
      RESTART IDENTITY
    `);
    await client.query('ALTER SEQUENCE sales_order_no_seq RESTART WITH 1');
    await client.query('ALTER SEQUENCE stock_transfer_no_seq RESTART WITH 1');
    await client.query('ALTER SEQUENCE payment_receipt_no_seq RESTART WITH 1');
    await client.query('ALTER SEQUENCE users_employee_id_seq RESTART WITH 1');

    await client.query(
      'INSERT INTO departments (name) VALUES ($1), ($2)',
      ['Production', 'Logistics'],
    );
    await client.query(
      'INSERT INTO shifts (name) VALUES ($1), ($2), ($3)',
      ['Morning', 'Evening', 'Night'],
    );

    const passwordHash = await bcrypt.hash(seedPassword, 10);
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

    const salesOfficer = await client.query('SELECT id FROM users WHERE email = $1', ['sales_officer@factoryone.com']);
    const warehouseOfficer = await client.query('SELECT id FROM users WHERE email = $1', ['warehouse_officer@factoryone.com']);
    const salesOfficerId = salesOfficer.rows[0].id;
    const warehouseOfficerId = warehouseOfficer.rows[0].id;

    await client.query(
      `INSERT INTO warehouses (name, location) VALUES
       ('Chattogram Main Warehouse', 'Chattogram'),
       ('Dhaka Depot', 'Dhaka')`,
    );
    await client.query(
      `INSERT INTO products (sku, name, unit, unit_price, reorder_level) VALUES
       ('TMT-10', 'TMT Bar 10mm', 'tonne', 92000, 20),
       ('TMT-12', 'TMT Bar 12mm', 'tonne', 95000, 20),
       ('TMT-16', 'TMT Bar 16mm', 'tonne', 94000, 20),
       ('MS-ROD', 'MS Rod', 'tonne', 88000, 20),
       ('BW-01', 'Binding Wire', 'tonne', 105000, 20)`,
    );

    const warehouses = await client.query('SELECT id, name FROM warehouses');
    const products = await client.query('SELECT id, sku FROM products');
    const stockByWarehouse = {
      'Chattogram Main Warehouse': { 'TMT-10': 180, 'TMT-12': 240, 'TMT-16': 125, 'MS-ROD': 90, 'BW-01': 65 },
      'Dhaka Depot': { 'TMT-10': 12, 'TMT-12': 85, 'TMT-16': 110, 'MS-ROD': 75, 'BW-01': 48 },
    };
    for (const warehouse of warehouses.rows) {
      for (const product of products.rows) {
        const quantity = stockByWarehouse[warehouse.name][product.sku];
        await client.query(
          'INSERT INTO warehouse_stock (warehouse_id, product_id, quantity) VALUES ($1, $2, $3)',
          [warehouse.id, product.id, quantity],
        );
        await client.query(
          `INSERT INTO stock_movements
             (warehouse_id, product_id, movement_type, quantity_change, balance_after, note, created_by)
           VALUES ($1, $2, 'stock_in', $3, $3, 'Opening stock', $4)`,
          [warehouse.id, product.id, quantity, warehouseOfficerId],
        );
      }
    }

    await client.query(
      `INSERT INTO customers (name, phone, address, credit_limit, created_by) VALUES
       ('Meghna Builders Ltd.', '+8801712345601', 'Agrabad, Chattogram', 3500000, $1),
       ('Eastern Steel Traders', '+8801812345602', 'Khatunganj, Chattogram', 2500000, $1),
       ('Bashundhara Construction Supply', '+8801912345603', 'Tejgaon Industrial Area, Dhaka', 5000000, $1),
       ('Padma Engineering & Materials', '+8801612345604', 'Motijheel, Dhaka', 1800000, $1),
       ('Rupsha Infrastructure', '+8801512345605', 'Sonadanga, Khulna', 1200000, $1),
       ('Karim & Sons Hardware', '+8801412345606', 'Zindabazar, Sylhet', 650000, $1)`,
      [salesOfficerId],
    );

    await client.query('COMMIT');
    console.log('Seeded inventory demo data: 2 warehouses, 5 products, 10 opening stock balances, and 6 customers.');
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
