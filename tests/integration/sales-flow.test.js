const assert = require('node:assert/strict');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const integrationPassword = randomBytes(32).toString('base64url');

function hashIdempotencyRequest(operation, resourceId, input) {
  const resourceField = operation === 'customer_receipt' ? 'customer_id' : 'order_id';
  const canonicalFields = { operation };
  canonicalFields[resourceField] = Number(resourceId);
  canonicalFields.amount = input.amount;
  canonicalFields.method = input.method;
  canonicalFields.reference = input.reference ?? null;
  if (operation === 'customer_receipt') canonicalFields.note = input.note ?? null;
  return createHash('sha256').update(JSON.stringify(canonicalFields)).digest('hex');
}

const testDatabaseUrl = process.env.DATABASE_URL_TEST;
const configuredDatabaseUrl = process.env.DATABASE_URL;
let testDatabaseName;
try {
  testDatabaseName = testDatabaseUrl ? decodeURIComponent(new URL(testDatabaseUrl).pathname.slice(1)) : null;
} catch {
  testDatabaseName = null;
}
let skipReason;
if (!testDatabaseUrl) {
  skipReason = 'DATABASE_URL_TEST is missing; integration tests require an explicitly configured test database.';
} else if (configuredDatabaseUrl && configuredDatabaseUrl === testDatabaseUrl) {
  skipReason = 'DATABASE_URL_TEST matches DATABASE_URL; refusing to seed the configured non-test database.';
} else if (!testDatabaseName?.endsWith('_test')) {
  skipReason = `DATABASE_URL_TEST must name a database ending in _test; found ${testDatabaseName || 'an invalid database URL'}. Refusing to migrate or seed it.`;
}

function runSeed(emptyEnvPath) {
  const seedPath = path.join(__dirname, '..', '..', 'src', 'db', 'seed.js');
  const result = spawnSync(process.execPath, [seedPath], {
    cwd: path.join(__dirname, '..', '..'),
    encoding: 'utf8',
    env: {
      ...process.env,
      DATABASE_URL: testDatabaseUrl,
      DOTENV_CONFIG_PATH: emptyEnvPath,
      ALLOW_SEED: 'true',
      SEED_PASSWORD: integrationPassword,
    },
    timeout: 120_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Test database seed failed (exit ${result.status}).\n${result.stdout}\n${result.stderr}`);
  }
}

function runMigrations(emptyEnvPath) {
  const migrationPath = path.join(__dirname, '..', '..', 'src', 'db', 'migrate.js');
  const result = spawnSync(process.execPath, [migrationPath], {
    cwd: path.join(__dirname, '..', '..'),
    encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: testDatabaseUrl, DOTENV_CONFIG_PATH: emptyEnvPath },
    timeout: 120_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Test database migrations failed (exit ${result.status}).\n${result.stdout}\n${result.stderr}`);
  }
}

async function readUsersForMigrationCheck() {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: testDatabaseUrl });
  try {
    const table = await pool.query(
      `SELECT 1 FROM information_schema.tables
       WHERE table_schema = current_schema() AND table_name = 'users'`,
    );
    if (!table.rowCount) return null;
    const columns = await pool.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'users'`,
    );
    const names = new Set(columns.rows.map(({ column_name }) => column_name));
    if (!names.has('employee_id')) return null;
    const status = names.has('status') ? 'status' : "'active'::text AS status";
    const result = await pool.query(
      `SELECT id, employee_id, ${status} FROM users ORDER BY id`,
    );
    return result.rows;
  } finally {
    await pool.end();
  }
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve(server.address());
    });
  });
}

function closeServer(server) {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeIdleConnections?.();
  });
}

test('sales flow integration', { skip: skipReason }, async (t) => {
  // Set the test-only URL before loading the app or pool modules.
  process.env.DATABASE_URL = testDatabaseUrl;
  process.env.LOGIN_RATE_LIMIT_MAX = '100';
  process.env.ENABLE_DEMO_ACCOUNTS = 'true';
  process.env.ENABLE_API_DOCS = 'true';
  const emptyEnvPath = path.join(os.tmpdir(), `factoryone-test-${randomUUID()}.env`);
  await fs.writeFile(emptyEnvPath, '');
  try {
    const usersBeforeMigration = await readUsersForMigrationCheck();
    runMigrations(emptyEnvPath);
    if (usersBeforeMigration !== null) {
      assert.deepEqual(await readUsersForMigrationCheck(), usersBeforeMigration);
    }
    runSeed(emptyEnvPath);
  } finally {
    await fs.unlink(emptyEnvPath);
  }

  const app = require('../../src/app');
  const { pool } = require('../../src/db/pool');
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    await closeServer(server);
    await pool.end();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.once('listening', resolve);
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/v1`;
  async function request(route, { token, method = 'GET', body, headers: extraHeaders = {} } = {}) {
    const response = await fetch(`${baseUrl}${route}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...extraHeaders,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const payload = await response.json();
    return { status: response.status, payload, data: payload.data };
  }
  await t.test('employee ID migration backfills by user ID and continues its sequence in an isolated schema', async () => {
    const client = await pool.connect();
    const schemaName = `employee_ids_${randomUUID().replace(/-/g, '')}`;
    try {
      await client.query(`CREATE SCHEMA "${schemaName}"`);
      await client.query(`SET search_path TO "${schemaName}"`);
      await client.query('CREATE TABLE users (id SERIAL PRIMARY KEY)');
      await client.query('INSERT INTO users (id) VALUES (2), (7), (23)');
      await client.query("SELECT setval(pg_get_serial_sequence('users', 'id'), 23)");
      const migrationPath = path.join(__dirname, '..', '..', 'src', 'db', 'migrations', '009_employee_ids.sql');
      const migrationSql = await fs.readFile(migrationPath, 'utf8');
      await client.query(migrationSql);

      const existingUsers = await client.query('SELECT id, employee_id FROM users ORDER BY id');
      assert.deepEqual(existingUsers.rows, [
        { id: 2, employee_id: 'EMP-0001' },
        { id: 7, employee_id: 'EMP-0002' },
        { id: 23, employee_id: 'EMP-0003' },
      ]);
      const insertedUser = await client.query('INSERT INTO users DEFAULT VALUES RETURNING id, employee_id');
      assert.deepEqual(insertedUser.rows[0], { id: 24, employee_id: 'EMP-0004' });
    } finally {
      try {
        await client.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      } finally {
        try {
          await client.query('RESET search_path');
        } finally {
          client.release();
        }
      }
    }
  });

  await t.test('HTTP login accepts employee ID case variants and both email fields; /auth/me returns the same employee ID', async () => {
    const user = await pool.query(
      "SELECT employee_id, email FROM users WHERE email = 'sales_officer@factoryone.com'",
    );
    const employeeId = user.rows[0].employee_id;
    const cases = [
      { identifier: employeeId.toUpperCase() },
      { identifier: employeeId.toLowerCase() },
      { identifier: user.rows[0].email, header: 'identifier' },
      { email: user.rows[0].email, header: 'legacy email' },
    ];

    for (const [index, loginBody] of cases.entries()) {
      const { header, ...body } = loginBody;
      const loginResult = await request('/auth/login', {
        method: 'POST',
        body: { ...body, password: integrationPassword },
        headers: { 'x-forwarded-for': `192.0.2.${index + 1}` },
      });
      assert.equal(loginResult.status, 200, `${header || 'employee ID'} login: ${JSON.stringify(loginResult.payload)}`);
      const profile = await request('/auth/me', { token: loginResult.data.token });
      assert.equal(profile.status, 200, JSON.stringify(profile.payload));
      assert.equal(profile.data.employee_id, employeeId);
    }
  });

  await t.test('wrong password, unknown employee ID, and inactive user return the same login failure', async () => {
    const user = await pool.query(
      "SELECT id, employee_id FROM users WHERE email = 'sales_officer@factoryone.com'",
    );
    await pool.query('UPDATE users SET is_active = FALSE WHERE id = $1', [user.rows[0].id]);
    try {
      const cases = [
        { identifier: user.rows[0].employee_id, password: 'wrong-password' },
        { identifier: 'EMP-99999999', password: integrationPassword },
        { identifier: user.rows[0].employee_id, password: integrationPassword },
      ];
      const failures = await Promise.all(cases.map((body, index) => request('/auth/login', {
        method: 'POST',
        body,
        headers: { 'x-forwarded-for': `198.51.100.${index + 1}` },
      })));
      assert.deepEqual(failures.map((failure) => failure.status), [401, 401, 401]);
      assert.deepEqual(failures.map((failure) => failure.payload.message), [
        'Invalid email or password',
        'Invalid email or password',
        'Invalid email or password',
      ]);
    } finally {
      await pool.query('UPDATE users SET is_active = TRUE WHERE id = $1', [user.rows[0].id]);
    }
  });

  async function login(email, role) {
    const result = await request('/auth/login', {
      method: 'POST', body: { email, password: integrationPassword },
    });
    assert.equal(result.status, 200, `login for ${role}: ${JSON.stringify(result.payload)}`);
    assert.equal(result.data.user.role, role);
    return result.data.token;
  }
  const employeeIdUser = await pool.query(
    "SELECT id, employee_id, email FROM users WHERE email = 'sales_officer@factoryone.com'",
  );
  assert.match(employeeIdUser.rows[0].employee_id, /^EMP-[0-9]{4,}$/);
  const beforeNewUser = await pool.query('SELECT COUNT(*)::int AS count FROM users');
  const newUser = await pool.query(
    `INSERT INTO users (full_name, email, password_hash, role, is_active)
     VALUES ('Employee ID Test', $1, $2, 'employee', TRUE) RETURNING id, employee_id`,
    [`employee_id_${randomUUID()}@factoryone.com`, require('bcrypt').hashSync(integrationPassword, 10)],
  );
  assert.match(newUser.rows[0].employee_id, /^EMP-[0-9]{4,}$/);
  assert.equal(Number(newUser.rows[0].employee_id.slice(4)), beforeNewUser.rows[0].count + 1);
  assert.equal((await pool.query('SELECT COUNT(DISTINCT LOWER(employee_id))::int AS count FROM users')).rows[0].count,
    (await pool.query('SELECT COUNT(*)::int AS count FROM users')).rows[0].count);
  const backfill = await pool.query(
    `SELECT id, employee_id, ROW_NUMBER() OVER (ORDER BY id)::int AS ordinal
     FROM users ORDER BY id`,
  );
  assert.ok(backfill.rows.every((row) => row.employee_id === `EMP-${String(row.ordinal).padStart(4, '0')}`));
  async function getStock(token, warehouseId, productId) {
    const result = await request(`/stock?warehouse_id=${warehouseId}&product_id=${productId}`, { token });
    assert.equal(result.status, 200, JSON.stringify(result.payload));
    assert.equal(result.data.items.length, 1);
    return result.data.items[0].quantity;
  }
  async function getMovements(token, warehouseId, productId) {
    const result = await request(`/stock/movements?warehouse_id=${warehouseId}&product_id=${productId}`, { token });
    assert.equal(result.status, 200, JSON.stringify(result.payload));
    return result.data.items;
  }
  async function createCustomer(token, name, creditLimit) {
    const result = await request('/customers', {
      token, method: 'POST', body: {
        name, phone: '+8801700000000', address: 'Dhaka, Bangladesh', credit_limit: creditLimit,
      },
    });
    assert.equal(result.status, 201, JSON.stringify(result.payload));
    return result.data;
  }
  async function createOrder(token, customerId, warehouseId, productId, quantity) {
    const result = await request('/sales-orders', {
      token, method: 'POST', body: {
        customer_id: customerId, warehouse_id: warehouseId,
        items: [{ product_id: productId, quantity }],
      },
    });
    assert.equal(result.status, 201, JSON.stringify(result.payload));
    return result.data;
  }
  async function confirm(token, orderId, body) {
    return request(`/sales-orders/${orderId}/confirm`, { token, method: 'POST', ...(body === undefined ? {} : { body }) });
  }
  async function createReceipt(token, customerId, body) {
    return request(`/customers/${customerId}/receipts`, { token, method: 'POST', body });
  }

  const tokens = {
    sales: await login('sales_officer@factoryone.com', 'sales_officer'),
    warehouse: await login('warehouse_officer@factoryone.com', 'warehouse_officer'),
    manager: await login('manager@factoryone.com', 'manager'),
    admin: await login('admin@factoryone.com', 'admin'),
    employee: await login('employee@factoryone.com', 'employee'),
    hrOfficer: await login('hr_officer@factoryone.com', 'hr_officer'),
  };

  await t.test('sales order search and payment filters aggregate totals before pagination and stay role-scoped', async () => {
    const tag = randomUUID();
    const customer = await createCustomer(tokens.sales, `Order list filters ${tag}`, '1000000.00');
    const users = await pool.query(
      `SELECT id, email FROM users
       WHERE email IN ('sales_officer@factoryone.com', 'manager@factoryone.com')`,
    );
    const warehouse = await pool.query(
      "SELECT id FROM warehouses WHERE name = 'Chattogram Main Warehouse'",
    );
    const userIds = Object.fromEntries(users.rows.map((user) => [user.email, user.id]));

    async function addOrder(totalAmount, createdBy, status = 'confirmed') {
      const result = await pool.query(
        `INSERT INTO sales_orders (customer_id, warehouse_id, status, total_amount, created_by, confirmed_at)
         VALUES ($1, $2, $3, $4, $5, CASE WHEN $3::sales_order_status = 'confirmed' THEN NOW() END)
         RETURNING id, order_no`,
        [customer.id, warehouse.rows[0].id, status, totalAmount, createdBy],
      );
      return result.rows[0];
    }

    async function addPayments(order, amounts, receivedBy) {
      for (const amount of amounts) {
        await pool.query(
          `INSERT INTO payments (order_id, customer_id, amount, method, received_by)
           VALUES ($1, $2, $3, 'cash', $4)`,
          [order.id, customer.id, amount, receivedBy],
        );
      }
    }

    const partialOrder = await addOrder('100.00', userIds['sales_officer@factoryone.com']);
    const unpaidOrder = await addOrder('50.00', userIds['sales_officer@factoryone.com']);
    const paidOrderOne = await addOrder('40.00', userIds['sales_officer@factoryone.com']);
    const paidOrderTwo = await addOrder('30.00', userIds['sales_officer@factoryone.com']);
    await addOrder('99.00', userIds['sales_officer@factoryone.com'], 'draft');
    const managerOrder = await addOrder('70.00', userIds['manager@factoryone.com']);
    await addPayments(partialOrder, ['10.00', '15.00'], userIds['sales_officer@factoryone.com']);
    await addPayments(paidOrderOne, ['20.00', '20.00'], userIds['sales_officer@factoryone.com']);
    await addPayments(paidOrderTwo, ['10.00', '20.00'], userIds['sales_officer@factoryone.com']);
    await addPayments(managerOrder, ['5.00'], userIds['manager@factoryone.com']);

    const byOrderNumber = await request(
      `/sales-orders?${new URLSearchParams({ search: partialOrder.order_no })}`,
      { token: tokens.sales },
    );
    assert.equal(byOrderNumber.status, 200, JSON.stringify(byOrderNumber.payload));
    assert.equal(byOrderNumber.data.total, 1);
    assert.equal(byOrderNumber.data.items[0].id, partialOrder.id);

    const byCustomer = await request(
      `/sales-orders?${new URLSearchParams({ search: customer.name })}`,
      { token: tokens.sales },
    );
    assert.equal(byCustomer.status, 200, JSON.stringify(byCustomer.payload));
    assert.equal(byCustomer.data.total, 5);
    assert.ok(byCustomer.data.items.every((order) => order.customer_name === customer.name));
    assert.ok(byCustomer.data.items.every((order) => order.created_by === userIds['sales_officer@factoryone.com']));

    async function getPage(token, payment, page) {
      const query = new URLSearchParams({ search: customer.name, payment, page: String(page), limit: '1' });
      return request(`/sales-orders?${query}`, { token });
    }

    const unpaidPageOne = await getPage(tokens.sales, 'unpaid', 1);
    const unpaidPageTwo = await getPage(tokens.sales, 'unpaid', 2);
    assert.equal(unpaidPageOne.status, 200, JSON.stringify(unpaidPageOne.payload));
    assert.equal(unpaidPageOne.data.total, 2);
    assert.equal(unpaidPageTwo.data.total, 2);
    assert.notEqual(unpaidPageOne.data.items[0].id, unpaidPageTwo.data.items[0].id);

    const paidPageOne = await getPage(tokens.sales, 'paid', 1);
    const paidPageTwo = await getPage(tokens.sales, 'paid', 2);
    assert.equal(paidPageOne.data.total, 2);
    assert.equal(paidPageTwo.data.total, 2);
    assert.notEqual(paidPageOne.data.items[0].id, paidPageTwo.data.items[0].id);
    assert.ok([paidOrderOne.id, paidOrderTwo.id].includes(paidPageOne.data.items[0].id));
    assert.equal(paidPageOne.data.items[0].outstanding_amount, '0.00');

    const partial = byOrderNumber.data.items[0];
    assert.equal(partial.total_amount, '100.00');
    assert.equal(partial.paid_amount, '25.00');
    assert.equal(partial.outstanding_amount, '75.00');
    for (const order of [...byCustomer.data.items, ...unpaidPageOne.data.items, ...paidPageOne.data.items]) {
      assert.match(order.total_amount, /^\d+\.\d{2}$/);
      assert.match(order.paid_amount, /^\d+\.\d{2}$/);
      assert.match(order.outstanding_amount, /^\d+\.\d{2}$/);
    }

    const managerUnpaidOne = await getPage(tokens.manager, 'unpaid', 1);
    const managerUnpaidTwo = await getPage(tokens.manager, 'unpaid', 2);
    const managerUnpaidThree = await getPage(tokens.manager, 'unpaid', 3);
    assert.equal(managerUnpaidOne.data.total, 3);
    assert.equal(managerUnpaidTwo.data.total, 3);
    assert.equal(managerUnpaidThree.data.total, 3);
    assert.ok([
      managerUnpaidOne.data.items[0].id,
      managerUnpaidTwo.data.items[0].id,
      managerUnpaidThree.data.items[0].id,
    ].includes(managerOrder.id));

    const invalidPayment = await request('/sales-orders?payment=partially-paid', { token: tokens.sales });
    assert.equal(invalidPayment.status, 400);
    const invalidSearch = await request('/sales-orders?search=first&search=second', { token: tokens.sales });
    assert.equal(invalidSearch.status, 400);
  });

  await t.test('HR approvals stay assigned-user scoped and employees cannot view or decide HR approvals', async () => {
    const users = await pool.query(
      `SELECT id, email FROM users
       WHERE email IN ('employee2@factoryone.com', 'employee3@factoryone.com', 'manager@factoryone.com', 'hr_officer@factoryone.com')`,
    );
    const userIds = Object.fromEntries(users.rows.map((user) => [user.email, user.id]));
    const leaveRequests = await pool.query(
      `INSERT INTO leave_requests (user_id, type, from_date, to_date, reason)
       VALUES
         ($1, 'annual', '2035-01-10', '2035-01-11', 'HR-scoped approval'),
         ($2, 'annual', '2035-02-10', '2035-02-11', 'Manager-scoped approval')
       RETURNING id, user_id`,
      [userIds['employee2@factoryone.com'], userIds['employee3@factoryone.com']],
    );
    const hrApproval = await pool.query(
      `INSERT INTO approval_requests (type, reference_id, requester_id, approver_id, status)
       VALUES ('leave', $1, $2, $3, 'pending') RETURNING id`,
      [
        leaveRequests.rows[0].id,
        userIds['employee2@factoryone.com'],
        userIds['hr_officer@factoryone.com'],
      ],
    );
    await pool.query(
      `INSERT INTO approval_requests (type, reference_id, requester_id, approver_id, status)
       VALUES ('leave', $1, $2, $3, 'pending')`,
      [
        leaveRequests.rows[1].id,
        userIds['employee3@factoryone.com'],
        userIds['manager@factoryone.com'],
      ],
    );

    const hrPending = await request('/approvals/pending', { token: tokens.hrOfficer });
    assert.equal(hrPending.status, 200, JSON.stringify(hrPending.payload));
    assert.deepEqual(hrPending.data.map((approval) => approval.id), [hrApproval.rows[0].id]);

    const employeePending = await request('/approvals/pending', { token: tokens.employee });
    assert.equal(employeePending.status, 200, JSON.stringify(employeePending.payload));
    assert.ok(employeePending.data.every((approval) => approval.id !== hrApproval.rows[0].id));
    const employeeDetail = await request(`/approvals/${hrApproval.rows[0].id}`, { token: tokens.employee });
    assert.equal(employeeDetail.status, 403);
    const employeeDecision = await request(`/approvals/${hrApproval.rows[0].id}/decision`, {
      token: tokens.employee, method: 'POST', body: { decision: 'approved' },
    });
    assert.equal(employeeDecision.status, 403);

    const hrDecision = await request(`/approvals/${hrApproval.rows[0].id}/decision`, {
      token: tokens.hrOfficer, method: 'POST', body: { decision: 'approved' },
    });
    assert.equal(hrDecision.status, 200, JSON.stringify(hrDecision.payload));
  });

  await t.test('documentation endpoint and focused demo accounts are available', async () => {
    const openapiResponse = await fetch(`${new URL(baseUrl).origin}/api-docs.json`);
    const openapi = await openapiResponse.json();
    assert.equal(openapiResponse.status, 200);
    assert.equal(openapi.openapi, '3.0.0');
    assert.ok(openapi.paths['/api/v1/sales-orders']);
    assert.ok(openapi.paths['/api/v1/stock/availability']);
    assert.ok(openapi.paths['/api/v1/stock-transfers']);
    assert.ok(openapi.paths['/api/v1/stock-transfers/{id}/cancel']);
    const enabledFlag = process.env.ENABLE_DEMO_ACCOUNTS;
    delete process.env.ENABLE_DEMO_ACCOUNTS;
    const disabledAccounts = await request('/auth/demo-accounts');
    assert.equal(disabledAccounts.status, 404, JSON.stringify(disabledAccounts.payload));
    assert.deepEqual(disabledAccounts.payload, { success: false, data: null, message: 'Not found' });
    process.env.ENABLE_DEMO_ACCOUNTS = 'true';
    const accounts = await request('/auth/demo-accounts');
    if (enabledFlag === undefined) delete process.env.ENABLE_DEMO_ACCOUNTS;
    else process.env.ENABLE_DEMO_ACCOUNTS = enabledFlag;
    assert.equal(accounts.status, 200);
    assert.deepEqual(accounts.data.map((account) => account.role).sort(), ['admin', 'manager', 'sales_officer', 'warehouse_officer']);
  });

  await t.test('all API routes except health, login, and demo accounts require authentication', async () => {
    const origin = new URL(baseUrl).origin;
    const specResponse = await fetch(`${origin}/api-docs.json`);
    assert.equal(specResponse.status, 200);
    const spec = await specResponse.json();
    const methods = new Set(['get', 'post', 'put', 'patch', 'delete', 'options', 'head']);
    const publicRoutes = new Set([
      'GET /api/v1/health',
      'POST /api/v1/auth/login',
      'GET /api/v1/auth/demo-accounts',
      // Public by design: rate-limited, creates a pending account.
      'POST /api/v1/auth/register',
    ]);
    const routes = [{ path: '/api/v1/auth/me', method: 'get' }];
    const knownRoutes = new Set(['GET /api/v1/auth/me']);
    for (const [path, pathSpec] of Object.entries(spec.paths)) {
      for (const method of Object.keys(pathSpec)) {
        if (methods.has(method)) {
          const key = `${method.toUpperCase()} ${path}`;
          if (publicRoutes.has(key)) continue;
          if (!knownRoutes.has(key)) {
            routes.push({ path, method });
            knownRoutes.add(key);
          }
        }
      }
    }
    const adminRoutes = [
      'GET /api/v1/admin/overview',
      'GET /api/v1/admin/users',
      'GET /api/v1/admin/users/{id}',
      'POST /api/v1/admin/users/{id}/approve',
      'POST /api/v1/admin/users/{id}/reject',
      'PATCH /api/v1/admin/users/{id}',
      'GET /api/v1/admin/audit-logs',
    ];
    for (const route of adminRoutes) {
      assert.ok(knownRoutes.has(route), `Admin route is missing from protected routes: ${route}`);
    }

    const registerResponse = await fetch(`${origin}/api/v1/auth/register`, { method: 'POST' });
    assert.equal(registerResponse.status, 400, 'public registration should reject an empty body, not require authentication');

    const failures = [];
    for (const route of routes) {
      const urlPath = route.path.replace(/\{[^}]+\}/g, '1');
      const response = await fetch(`${origin}${urlPath}`, { method: route.method.toUpperCase() });
      if (response.status !== 401) failures.push(`${route.method.toUpperCase()} ${route.path}: ${response.status}`);
    }
    assert.deepEqual(failures, [], `Routes that did not return 401 without a token:\n${failures.join('\n')}`);
  });

  await t.test('leave approval notifications identify the request type', async () => {
    const leave = await request('/leave', {
      token: tokens.employee, method: 'POST',
      body: { type: 'annual', from_date: '2030-06-10', to_date: '2030-06-11', reason: 'Integration notification title example' },
    });
    assert.equal(leave.status, 201, JSON.stringify(leave.payload));
    const pending = await request('/approvals/pending', { token: tokens.manager });
    const leaveApproval = pending.data.find((item) => item.type === 'leave' && item.reference_id === leave.data.id);
    assert.ok(leaveApproval);
    const requestedNotifications = await request('/notifications', { token: tokens.manager });
    const requested = requestedNotifications.data.items.find((item) => item.title === 'Leave request approval requested');
    assert.ok(requested);
    const decision = await decide(tokens.manager, leaveApproval.id, 'approved');
    assert.equal(decision.status, 200);
    const requesterNotifications = await request('/notifications', { token: tokens.employee });
    const approved = requesterNotifications.data.items.find((item) => item.title === 'Leave request approved');
    assert.ok(approved);
    const read = await request(`/notifications/${approved.id}/read`, { token: tokens.employee, method: 'PATCH', body: {} });
    assert.equal(read.status, 200);
  });

  const productsResult = await request('/products?limit=100', { token: tokens.sales });
  assert.equal(productsResult.status, 200);
  const productBySku = Object.fromEntries(productsResult.data.items.map((product) => [product.sku, product]));
  const warehousesResult = await request('/warehouses?limit=100', { token: tokens.sales });
  assert.equal(warehousesResult.status, 200);
  const warehouseByName = Object.fromEntries(warehousesResult.data.items.map((warehouse) => [warehouse.name, warehouse]));
  const product10 = productBySku['TMT-10'];
  const product12 = productBySku['TMT-12'];
  const product16 = productBySku['TMT-16'];
  const chattogram = warehouseByName['Chattogram Main Warehouse'];
  const dhaka = warehouseByName['Dhaka Depot'];
  assert.ok(product10 && product12 && product16 && chattogram && dhaka, 'seeded products and warehouses exist');

  await t.test('product search, SKU conflicts, and product write permissions', async () => {
    const warehouseProduct = await request('/products', {
      token: tokens.warehouse, method: 'POST', body: {
        sku: 'INTEGRATION-MASTER-SKU', name: 'Integration Master Product', unit_price: '123.00',
      },
    });
    assert.equal(warehouseProduct.status, 201, JSON.stringify(warehouseProduct.payload));

    const duplicateCreate = await request('/products', {
      token: tokens.warehouse, method: 'POST', body: {
        sku: product10.sku, name: 'Integration Duplicate SKU', unit_price: '123.00',
      },
    });
    assert.equal(duplicateCreate.status, 409);
    assert.equal(duplicateCreate.payload.message, 'A product with this SKU already exists');

    const duplicatePatch = await request(`/products/${warehouseProduct.data.id}`, {
      token: tokens.warehouse, method: 'PATCH', body: { sku: product10.sku },
    });
    assert.equal(duplicatePatch.status, 409);
    assert.equal(duplicatePatch.payload.message, 'A product with this SKU already exists');

    const bySku = await request('/products?search=tMt-10', { token: tokens.sales });
    assert.equal(bySku.status, 200);
    assert.ok(bySku.data.items.some((product) => product.id === product10.id), 'SKU search is case-insensitive');

    const managerCreate = await request('/products', {
      token: tokens.manager, method: 'POST', body: {
        sku: 'INTEGRATION-MANAGER-SKU', name: 'Integration Manager Product', unit_price: '1.00',
      },
    });
    assert.equal(managerCreate.status, 403);

    const deactivate = await request(`/products/${warehouseProduct.data.id}`, {
      token: tokens.warehouse, method: 'PATCH', body: { is_active: false },
    });
    assert.equal(deactivate.status, 200, JSON.stringify(deactivate.payload));
    const inactiveStockIn = await request('/stock/in', {
      token: tokens.warehouse, method: 'POST', body: { warehouse_id: chattogram.id, product_id: warehouseProduct.data.id, quantity: '1' },
    });
    assert.equal(inactiveStockIn.status, 409);
    assert.equal(inactiveStockIn.payload.message, 'Cannot receive stock for an inactive product');

    await pool.query('UPDATE warehouses SET is_active = FALSE WHERE id = $1', [chattogram.id]);
    try {
      const inactiveWarehouseStockIn = await request('/stock/in', {
        token: tokens.warehouse, method: 'POST', body: { warehouse_id: chattogram.id, product_id: product10.id, quantity: '1' },
      });
      assert.equal(inactiveWarehouseStockIn.status, 409);
      assert.equal(inactiveWarehouseStockIn.payload.message, 'Cannot receive stock into an inactive warehouse');
    } finally {
      await pool.query('UPDATE warehouses SET is_active = TRUE WHERE id = $1', [chattogram.id]);
    }
  });

  await t.test('stock availability returns restricted fields, low stock, and zero for missing balances', async () => {
    const low = await request(`/stock/availability?warehouse_id=${dhaka.id}&product_id=${product10.id}`, { token: tokens.sales });
    assert.equal(low.status, 200, JSON.stringify(low.payload));
    assert.equal(low.data.items.length, 1);
    assert.equal(low.data.items[0].available_quantity, '12.000');
    assert.equal(low.data.items[0].availability_status, 'low');
    assert.deepEqual(Object.keys(low.data.items[0]).sort(), [
      'availability_status', 'available_quantity', 'product_id', 'product_name', 'sku', 'unit', 'unit_price', 'warehouse_id', 'warehouse_name',
    ].sort());

    const noStockProduct = await request('/products', {
      token: tokens.warehouse, method: 'POST', body: {
        sku: 'INTEGRATION-NOSTOCK', name: 'Integration No Stock Product', unit: 'tonne', unit_price: '12345.00', reorder_level: '10.000',
      },
    });
    assert.equal(noStockProduct.status, 201, JSON.stringify(noStockProduct.payload));
    const empty = await request(`/stock/availability?warehouse_id=${chattogram.id}&search=INTEGRATION-NOSTOCK`, { token: tokens.sales });
    assert.equal(empty.status, 200, JSON.stringify(empty.payload));
    assert.equal(empty.data.items.length, 1);
    assert.equal(empty.data.items[0].available_quantity, '0.000');
    assert.equal(empty.data.items[0].availability_status, 'out_of_stock');
    assert.deepEqual(Object.keys(empty.data.items[0]).sort(), Object.keys(low.data.items[0]).sort());

    const forbidden = await request('/stock/availability', { token: tokens.employee });
    assert.equal(forbidden.status, 403);
  });

  await t.test('admin overview returns safe activity totals and is restricted to admins', async () => {
    const tag = randomUUID();
    await pool.query(
      `INSERT INTO users (full_name, email, password_hash, role, status)
       VALUES ($1, $2, $3, 'transporter', 'active')`,
      [`Overview Transporter ${tag}`, `overview-transporter-${tag}@factoryone.com`,
        require('bcrypt').hashSync(integrationPassword, 10)],
    );
    const transporterToken = await login(`overview-transporter-${tag}@factoryone.com`, 'transporter');
    const otherRoleTokens = [
      tokens.sales,
      tokens.warehouse,
      tokens.manager,
      tokens.employee,
      tokens.hrOfficer,
      transporterToken,
    ];
    const forbiddenResponses = await Promise.all(
      otherRoleTokens.map((token) => request('/admin/overview', { token })),
    );
    assert.ok(forbiddenResponses.every((response) => response.status === 403));
    const unauthenticated = await request('/admin/overview');
    assert.equal(unauthenticated.status, 401);

    const before = await request('/admin/overview', { token: tokens.admin });
    assert.equal(before.status, 200, JSON.stringify(before.payload));
    assert.equal(before.payload.success, true);
    assert.match(before.data.generated_at, /^\d{4}-\d\d-\d\dT.*Z$/);
    assert.deepEqual(Object.keys(before.data).sort(), [
      'activity_today', 'failed_logins_24h', 'generated_at', 'pending_preview', 'recent_audit', 'users',
    ]);
    assert.deepEqual(Object.keys(before.data.users).sort(), [
      'active', 'active_by_role', 'disabled', 'pending', 'rejected',
    ]);
    assert.deepEqual(Object.keys(before.data.activity_today).sort(), [
      'failed_logins', 'logins', 'orders_created', 'payments_recorded', 'signups', 'stock_movements',
    ]);
    assert.ok(Array.isArray(before.data.pending_preview));
    assert.ok(Array.isArray(before.data.recent_audit));
    if (before.data.pending_preview.length) {
      assert.deepEqual(Object.keys(before.data.pending_preview[0]).sort(), [
        'created_at', 'id', 'name', 'signup_note',
      ]);
    }
    if (before.data.recent_audit.length) {
      assert.deepEqual(Object.keys(before.data.recent_audit[0]).sort(), [
        'action', 'actor_employee_id', 'actor_name', 'created_at', 'entity_id',
        'entity_type', 'id', 'summary',
      ]);
    }

    const pendingNote = 'overview pending signup '.repeat(8);
    const pendingUsers = await pool.query(
      `INSERT INTO users (full_name, email, password_hash, role, status, signup_note)
       VALUES
         ($1, $2, 'unused-test-hash', 'employee', 'pending', $3),
         ($4, $5, 'unused-test-hash', 'employee', 'pending', $6)
       RETURNING id, full_name`,
      [
        `Overview Pending Older ${tag}`, `overview-pending-older-${tag}@factoryone.com`, 'older note',
        `Overview Pending Newer ${tag}`, `overview-pending-newer-${tag}@factoryone.com`, pendingNote,
      ],
    );
    const adminId = (await pool.query(
      "SELECT id FROM users WHERE email = 'admin@factoryone.com'",
    )).rows[0].id;
    const customer = await pool.query(
      `INSERT INTO customers (name, created_by)
       VALUES ($1, $2) RETURNING id`,
      [`Overview Customer ${tag}`, adminId],
    );
    const warehouseId = (await pool.query('SELECT id FROM warehouses ORDER BY id LIMIT 1')).rows[0].id;
    const productId = (await pool.query('SELECT id FROM products ORDER BY id LIMIT 1')).rows[0].id;
    const order = await pool.query(
      `INSERT INTO sales_orders (customer_id, warehouse_id, status, total_amount, created_by)
       VALUES ($1, $2, 'draft', 10, $3) RETURNING id`,
      [customer.rows[0].id, warehouseId, adminId],
    );
    await pool.query(
      `INSERT INTO payments (order_id, customer_id, amount, method, received_by)
       VALUES ($1, $2, 1, 'cash', $3)`,
      [order.rows[0].id, customer.rows[0].id, adminId],
    );
    await pool.query(
      `INSERT INTO stock_movements
         (warehouse_id, product_id, movement_type, quantity_change, balance_after, created_by)
       VALUES ($1, $2, 'stock_in', 1, 1, $3)`,
      [warehouseId, productId, adminId],
    );
    await pool.query(
      `INSERT INTO audit_logs (actor_id, entity_type, entity_id, action, metadata, created_at)
       SELECT $1, 'user', i::int, 'user.update_role',
              jsonb_build_object(
                'role', 'manager',
                'employee_id', 'EMP-OVERVIEW',
                'password', 'must-not-appear',
                'identifier', 'also-must-not-appear'
              ),
              NOW() - INTERVAL '1 minute' + i * INTERVAL '1 second'
       FROM generate_series(1, 10) AS series(i)`,
      [adminId],
    );

    const failedLoginIdentifier = `overview-failed-${tag}@example.test`;
    const failedLogin = await request('/auth/login', {
      method: 'POST',
      body: { identifier: failedLoginIdentifier, password: integrationPassword },
      headers: { 'x-forwarded-for': '203.0.113.77' },
    });
    assert.equal(failedLogin.status, 401);

    const after = await request('/admin/overview', { token: tokens.admin });
    assert.equal(after.status, 200, JSON.stringify(after.payload));
    assert.equal(after.data.users.active, before.data.users.active);
    assert.equal(after.data.users.pending, before.data.users.pending + 2);
    assert.equal(after.data.users.rejected, before.data.users.rejected);
    assert.equal(after.data.users.disabled, before.data.users.disabled);
    assert.deepEqual(after.data.users.active_by_role, before.data.users.active_by_role);
    assert.equal(after.data.pending_preview.length, Math.min(3, before.data.users.pending + 2));
    assert.equal(after.data.pending_preview[0].id, pendingUsers.rows[1].id);
    assert.equal(after.data.pending_preview[0].name, pendingUsers.rows[1].full_name);
    assert.equal(after.data.pending_preview[0].signup_note.length, 120);
    assert.equal(after.data.activity_today.logins, before.data.activity_today.logins);
    assert.equal(after.data.activity_today.failed_logins, before.data.activity_today.failed_logins + 1);
    assert.equal(after.data.activity_today.signups, before.data.activity_today.signups);
    assert.equal(after.data.activity_today.orders_created, before.data.activity_today.orders_created + 1);
    assert.equal(after.data.activity_today.payments_recorded, before.data.activity_today.payments_recorded + 1);
    assert.equal(after.data.activity_today.stock_movements, before.data.activity_today.stock_movements + 1);
    assert.equal(after.data.failed_logins_24h, before.data.failed_logins_24h + 1);

    assert.equal(after.data.recent_audit.length, 8);
    assert.deepEqual(
      after.data.recent_audit.map(({ id }) => id),
      [...after.data.recent_audit]
        .sort((left, right) => (
          Date.parse(right.created_at) - Date.parse(left.created_at)
          || Number(right.id) - Number(left.id)
        ))
        .map(({ id }) => id),
    );
    const authEntry = after.data.recent_audit.find(({ action }) => action === 'auth.login_failed');
    assert.ok(authEntry);
    const failedLoginAudit = await pool.query(
      `SELECT id FROM audit_logs
       WHERE action = 'auth.login_failed' AND metadata->>'identifier' = $1
       ORDER BY created_at DESC, id DESC LIMIT 1`,
      [failedLoginIdentifier],
    );
    assert.equal(authEntry.id, failedLoginAudit.rows[0].id);
    assert.equal(authEntry.summary, null);
    assert.equal(authEntry.actor_name, null);
    assert.equal(authEntry.actor_employee_id, null);
    assert.equal(authEntry.entity_id, null);
    assert.equal(JSON.stringify(after.payload).includes(failedLoginIdentifier), false);
    assert.equal(JSON.stringify(after.payload).includes('must-not-appear'), false);
    for (const entry of after.data.recent_audit.filter(({ action }) => action.startsWith('auth.'))) {
      assert.equal(entry.summary, null);
      assert.equal(entry.actor_name, null);
      assert.equal(entry.actor_employee_id, null);
      assert.equal(entry.entity_id, null);
    }
    for (const entry of after.data.recent_audit.filter(({ action }) => action.startsWith('user.'))) {
      if (entry.summary !== null) {
        assert.match(entry.summary, /^(role|employee_id|reason):/);
        assert.equal(entry.summary.includes('must-not-appear'), false);
      }
    }
  });

  await t.test('dashboard summary is role-scoped and uses Dhaka day boundaries', async () => {
    const beforeAdmin = await request('/dashboard/summary', { token: tokens.admin });
    const beforeManager = await request('/dashboard/summary', { token: tokens.manager });
    const beforeSales = await request('/dashboard/summary', { token: tokens.sales });
    const beforeWarehouse = await request('/dashboard/summary', { token: tokens.warehouse });
    assert.equal(beforeAdmin.status, 200, JSON.stringify(beforeAdmin.payload));
    assert.equal(beforeManager.status, 200, JSON.stringify(beforeManager.payload));
    assert.equal(beforeSales.status, 200, JSON.stringify(beforeSales.payload));
    assert.equal(beforeWarehouse.status, 200, JSON.stringify(beforeWarehouse.payload));
    assert.ok(beforeAdmin.data.sales && beforeAdmin.data.inventory && beforeAdmin.data.transfers);
    assert.ok(beforeManager.data.sales && beforeManager.data.inventory && beforeManager.data.transfers);
    assert.ok(beforeSales.data.sales && beforeSales.data.collections && beforeSales.data.receivables);
    assert.equal(beforeSales.data.inventory, null);
    assert.equal(beforeSales.data.transfers, null);
    assert.ok(beforeWarehouse.data.inventory && beforeWarehouse.data.transfers);
    assert.equal(beforeWarehouse.data.sales, null);
    assert.equal(beforeWarehouse.data.collections, null);
    assert.equal(beforeWarehouse.data.receivables, null);
    const operationalQueries = [];
    const originalPoolQuery = pool.query;
    pool.query = function captureOperationalQueries(...args) {
      const statement = typeof args[0] === 'string' ? args[0] : args[0] && args[0].text;
      if (typeof statement === 'string') operationalQueries.push(statement);
      return originalPoolQuery.apply(this, args);
    };
    let employeeSummary;
    let hrSummary;
    try {
      employeeSummary = await request('/dashboard/summary', { token: tokens.employee });
      hrSummary = await request('/dashboard/summary', { token: tokens.hrOfficer });
    } finally {
      pool.query = originalPoolQuery;
    }
    for (const [role, result] of [['employee', employeeSummary], ['hr_officer', hrSummary]]) {
      assert.equal(result.status, 200, `${role}: ${JSON.stringify(result.payload)}`);
      assert.equal(result.payload.success, true);
      assert.ok(result.data.as_of && Number.isFinite(Date.parse(result.data.as_of)));
      for (const section of ['sales', 'collections', 'receivables', 'inventory', 'transfers']) {
        assert.equal(result.data[section], null, `${role} must not receive ${section} metrics`);
      }
    }
    assert.equal(
      operationalQueries.some((statement) => /\b(sales_orders|payments|warehouse_stock|stock_transfers)\b/i.test(statement)),
      false,
      'Employee and HR Officer summaries must not execute sales or warehouse data queries',
    );
    const dhakaDate = await pool.query("SELECT EXTRACT(DAY FROM NOW() AT TIME ZONE 'Asia/Dhaka')::int AS day");
    const isFirstDhakaDay = dhakaDate.rows[0].day === 1;

    const customer = await createCustomer(tokens.sales, 'Integration Dashboard Customer', '1000.00');
    const users = await pool.query(
      "SELECT id, email FROM users WHERE email IN ('sales_officer@factoryone.com', 'manager@factoryone.com')",
    );
    const salesId = users.rows.find((user) => user.email === 'sales_officer@factoryone.com').id;
    const managerId = users.rows.find((user) => user.email === 'manager@factoryone.com').id;
    const inserted = await pool.query(
      `WITH bounds AS (
         SELECT date_trunc('day', NOW() AT TIME ZONE 'Asia/Dhaka') AT TIME ZONE 'Asia/Dhaka' AS day_start
       ), orders AS (
         INSERT INTO sales_orders (customer_id, warehouse_id, status, total_amount, created_by, confirmed_at)
         SELECT $1, $2, 'confirmed', v.total, v.actor_id, b.day_start + v.offset_value
         FROM bounds b CROSS JOIN (VALUES
           ($3::int, 100::numeric, INTERVAL '-1 millisecond'),
           ($3::int, 200::numeric, INTERVAL '1 millisecond'),
           ($4::int, 300::numeric, INTERVAL '1 millisecond')
         ) AS v(actor_id, total, offset_value)
         RETURNING id, created_by, confirmed_at
       )
       INSERT INTO payments (order_id, customer_id, amount, method, received_by, received_at)
       SELECT o.id, $1, CASE WHEN o.created_by = $3 AND o.confirmed_at < (SELECT day_start FROM bounds) THEN 10 ELSE 20 END,
              'cash', $3, o.confirmed_at FROM orders o RETURNING order_id`,
      [customer.id, chattogram.id, salesId, managerId],
    );
    assert.equal(inserted.rowCount, 3);

    const afterAdmin = await request('/dashboard/summary', { token: tokens.admin });
    const afterSales = await request('/dashboard/summary', { token: tokens.sales });
    const afterManager = await request('/dashboard/summary', { token: tokens.manager });
    const afterWarehouse = await request('/dashboard/summary', { token: tokens.warehouse });
    assert.ok(afterAdmin.data.sales && afterAdmin.data.inventory && afterAdmin.data.transfers);
    assert.ok(afterManager.data.sales && afterManager.data.inventory && afterManager.data.transfers);
    assert.ok(afterSales.data.sales && afterSales.data.collections && afterSales.data.receivables);
    assert.ok(afterWarehouse.data.inventory && afterWarehouse.data.transfers);
    assert.equal(afterAdmin.data.sales.today_orders - beforeAdmin.data.sales.today_orders, 2);
    assert.equal(afterAdmin.data.sales.month_orders - beforeAdmin.data.sales.month_orders, isFirstDhakaDay ? 2 : 3);
    assert.equal(afterSales.data.sales.today_orders - beforeSales.data.sales.today_orders, 1);
    assert.equal(afterSales.data.sales.month_orders - beforeSales.data.sales.month_orders, isFirstDhakaDay ? 1 : 2);
    assert.equal(afterSales.data.sales.today_total, (Number(beforeSales.data.sales.today_total) + 200).toFixed(2));
    assert.equal(afterAdmin.data.sales.month_total, (Number(beforeAdmin.data.sales.month_total) + (isFirstDhakaDay ? 500 : 600)).toFixed(2));
    assert.equal(afterSales.data.collections.today_total, (Number(beforeSales.data.collections.today_total) + 20).toFixed(2));
    assert.equal(afterSales.data.receivables.total_outstanding, (Number(beforeSales.data.receivables.total_outstanding) + 270).toFixed(2));
    assert.equal(afterManager.data.sales.month_total, afterAdmin.data.sales.month_total);
    assert.equal(afterWarehouse.data.inventory.low_stock_items.length <= 10, true);
    assert.ok(afterAdmin.data.as_of && Number.isFinite(Date.parse(afterAdmin.data.as_of)));
  });

  await t.test('dashboard summary honors fixed Dhaka day/month boundaries, statuses, and low-stock ranking', async () => {
    const receivableBaseline = await pool.query(
      `WITH balances AS (
         SELECT o.customer_id, o.total_amount - COALESCE(SUM(p.amount), 0) AS outstanding
         FROM sales_orders o LEFT JOIN payments p ON p.order_id = o.id
         WHERE o.status = 'confirmed' GROUP BY o.id, o.customer_id, o.total_amount
         HAVING o.total_amount - COALESCE(SUM(p.amount), 0) > 0
       )
       SELECT COALESCE(SUM(outstanding), 0)::numeric(14,2)::text AS total,
              COUNT(DISTINCT customer_id)::int AS customers FROM balances`,
    );
    const customer = await createCustomer(tokens.sales, 'Integration Dashboard Boundary Customer', '10000.00');
    const salesUser = await pool.query("SELECT id FROM users WHERE email = 'sales_officer@factoryone.com'");
    const created = await pool.query(
      `INSERT INTO sales_orders (customer_id, warehouse_id, status, total_amount, created_by, created_at, confirmed_at)
       VALUES
         ($1, $2, 'confirmed', 100, $3, '2030-06-15T23:30:00+06:00', '2030-06-15T23:30:00+06:00'),
         ($1, $2, 'confirmed', 200, $3, '2030-06-16T00:30:00+06:00', '2030-06-16T00:30:00+06:00'),
         ($1, $2, 'confirmed', 300, $3, '2030-06-01T00:10:00+06:00', '2030-06-01T00:10:00+06:00'),
         ($1, $2, 'confirmed', 400, $3, '2030-05-31T23:50:00+06:00', '2030-05-31T23:50:00+06:00'),
         ($1, $2, 'cancelled', 500, $3, '2030-06-15T15:00:00+06:00', '2030-06-15T15:00:00+06:00'),
         ($1, $2, 'draft', 600, $3, '2030-06-15T14:00:00+06:00', '2030-06-15T14:00:00+06:00')
       RETURNING id, status, total_amount, confirmed_at`, [customer.id, chattogram.id, salesUser.rows[0].id],
    );
    const byDate = (timestamp) => created.rows.find((row) => new Date(row.confirmed_at).toISOString() === new Date(timestamp).toISOString());
    const todayOrder = byDate('2030-06-15T23:30:00+06:00');
    const tomorrowOrder = byDate('2030-06-16T00:30:00+06:00');
    const monthStartOrder = byDate('2030-06-01T00:10:00+06:00');
    const priorMonthOrder = byDate('2030-05-31T23:50:00+06:00');
    const cancelledOrder = created.rows.find((row) => row.status === 'cancelled');
    await pool.query(
      `INSERT INTO payments (order_id, customer_id, amount, method, received_by, received_at)
       VALUES
         ($1, $6, 25, 'cash', $7, '2030-06-15T23:40:00+06:00'),
         ($2, $6, 35, 'cash', $7, '2030-06-16T00:40:00+06:00'),
         ($3, $6, 45, 'cash', $7, '2030-06-01T00:20:00+06:00'),
         ($4, $6, 55, 'cash', $7, '2030-05-31T23:55:00+06:00'),
         ($5, $6, 65, 'cash', $7, '2030-06-15T23:45:00+06:00')`,
      [todayOrder.id, tomorrowOrder.id, monthStartOrder.id, priorMonthOrder.id, cancelledOrder.id, customer.id, salesUser.rows[0].id],
    );

    await pool.query(
      `INSERT INTO products (sku, name, unit_price, reorder_level)
       SELECT 'DASH-LOW-' || lpad(i::text, 2, '0'), 'Dashboard Low Stock ' || i, 1, 1000
       FROM generate_series(1, 12) AS i`,
    );
    await pool.query(
      `INSERT INTO warehouse_stock (warehouse_id, product_id, quantity)
       SELECT $1, id, substring(sku FROM 10)::numeric
       FROM products WHERE sku LIKE 'DASH-LOW-%'`, [chattogram.id],
    );

    const dashboardService = require('../../src/services/dashboard.service');
    const originalSummary = dashboardService.summary;
    dashboardService.summary = (actor) => originalSummary(actor, new Date('2030-06-15T06:00:00.000Z'));
    let result;
    try {
      result = await request('/dashboard/summary', { token: tokens.admin });
    } finally {
      dashboardService.summary = originalSummary;
    }
    assert.equal(result.status, 200, JSON.stringify(result.payload));
    assert.equal(result.data.as_of, '2030-06-15T06:00:00.000Z');
    assert.equal(result.data.sales.today_orders, 1);
    assert.equal(result.data.sales.today_total, '100.00');
    assert.equal(result.data.sales.month_orders, 3);
    assert.equal(result.data.sales.month_total, '600.00');
    assert.equal(result.data.collections.today_total, '25.00');
    assert.equal(result.data.collections.month_total, '105.00');
    assert.equal(result.data.receivables.total_outstanding, (Number(receivableBaseline.rows[0].total) + 840).toFixed(2));
    assert.equal(result.data.receivables.customers_with_dues, receivableBaseline.rows[0].customers + 1);
    assert.equal(result.data.inventory.low_stock_items.length, 10);
    const ratios = result.data.inventory.low_stock_items.map((item) => Number(item.quantity) / Number(item.reorder_level));
    assert.deepEqual(ratios, [...ratios].sort((a, b) => a - b));
    assert.equal(result.data.inventory.low_stock_items[0].sku, 'DASH-LOW-01');
  });

  let happyCustomer;
  let happyOrder;

  await t.test('happy path: order total, stock ledger, payment totals, double confirm, and paid cancellation', async () => {
    happyCustomer = await createCustomer(tokens.sales, 'Integration Happy Customer', '10000000.00');
    assert.equal(await getStock(tokens.warehouse, chattogram.id, product12.id), '240.000');
    happyOrder = await createOrder(tokens.sales, happyCustomer.id, chattogram.id, product12.id, '50');
    assert.equal(happyOrder.total_amount, '4750000.00');

    const confirmed = await confirm(tokens.sales, happyOrder.id);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.payload));
    assert.equal(confirmed.data.status, 'confirmed');
    assert.equal(await getStock(tokens.warehouse, chattogram.id, product12.id), '190.000');

    const saleRows = (await getMovements(tokens.warehouse, chattogram.id, product12.id))
      .filter((movement) => movement.movement_type === 'sale' && movement.reference_id === happyOrder.id);
    assert.equal(saleRows.length, 1);
    assert.equal(saleRows[0].balance_after, '190.000');

    const duplicateConfirm = await confirm(tokens.sales, happyOrder.id);
    assert.equal(duplicateConfirm.status, 409);
    assert.equal(await getStock(tokens.warehouse, chattogram.id, product12.id), '190.000');

    const firstPayment = await request(`/sales-orders/${happyOrder.id}/payments`, {
      token: tokens.sales, method: 'POST', body: { amount: '2000000.00', method: 'bank' },
    });
    assert.equal(firstPayment.status, 201, JSON.stringify(firstPayment.payload));
    assert.equal(firstPayment.data.outstanding_amount, '2750000.00');

    const beforeOverpayment = await request(`/payments?order_id=${happyOrder.id}`, { token: tokens.sales });
    assert.equal(beforeOverpayment.status, 200);
    assert.equal(beforeOverpayment.data.items.length, 1);
    const overpayment = await request(`/sales-orders/${happyOrder.id}/payments`, {
      token: tokens.sales, method: 'POST', body: { amount: '2750000.01', method: 'cash' },
    });
    assert.equal(overpayment.status, 409);
    const afterOverpayment = await request(`/payments?order_id=${happyOrder.id}`, { token: tokens.sales });
    assert.equal(afterOverpayment.data.items.length, 1, 'rejected overpayment creates no payment row');

    const finalPayment = await request(`/sales-orders/${happyOrder.id}/payments`, {
      token: tokens.sales, method: 'POST', body: { amount: '2750000.00', method: 'cash' },
    });
    assert.equal(finalPayment.status, 201, JSON.stringify(finalPayment.payload));
    assert.equal(finalPayment.data.outstanding_amount, '0.00');

    const cancelPaid = await request(`/sales-orders/${happyOrder.id}/cancel`, { token: tokens.sales, method: 'POST', body: {} });
    assert.equal(cancelPaid.status, 409);
    assert.equal(await getStock(tokens.warehouse, chattogram.id, product12.id), '190.000');
  });

  await t.test('single-order payment idempotency: replay, concurrency, conflicts, rollback, user scope, and legacy requests', async () => {
    async function confirmedOrder(label) {
      const customer = await createCustomer(tokens.sales, `Idempotent payment ${label}`, '1000000.00');
      const order = await createOrder(tokens.sales, customer.id, chattogram.id, product12.id, '1');
      assert.equal((await confirm(tokens.sales, order.id)).status, 200);
      return { customer, order };
    }
    async function paymentState(orderId) {
      return (await pool.query(
        `SELECT COUNT(*)::int AS count, COALESCE(SUM(amount), 0)::numeric(14,2)::text AS paid,
                (o.total_amount - COALESCE(SUM(amount), 0))::numeric(14,2)::text AS outstanding
         FROM sales_orders o LEFT JOIN payments p ON p.order_id = o.id WHERE o.id = $1 GROUP BY o.id`, [orderId],
      )).rows[0];
    }
    const { order: replayOrder } = await confirmedOrder('replay');
    const replayId = randomUUID();
    const replayBody = { amount: '10000.00', method: 'bank', reference: 'IDEMPOTENT-REPLAY', request_id: replayId };
    const first = await request(`/sales-orders/${replayOrder.id}/payments`, { token: tokens.sales, method: 'POST', body: replayBody });
    const repeated = await request(`/sales-orders/${replayOrder.id}/payments`, { token: tokens.sales, method: 'POST', body: replayBody });
    assert.equal(first.status, 201); assert.equal(repeated.status, 201);
    assert.deepEqual(repeated.data, first.data);
    assert.deepEqual(await paymentState(replayOrder.id), { count: 1, paid: '10000.00', outstanding: '85000.00' });

    const { order: concurrentOrder } = await confirmedOrder('concurrent');
    const concurrentBody = { amount: '12000.00', method: 'cash', request_id: randomUUID() };
    const concurrent = await Promise.all([1, 2].map(() => request(`/sales-orders/${concurrentOrder.id}/payments`, { token: tokens.sales, method: 'POST', body: concurrentBody })));
    assert.deepEqual(concurrent.map((item) => item.status), [201, 201]);
    assert.deepEqual(concurrent[0].data, concurrent[1].data);
    assert.deepEqual(await paymentState(concurrentOrder.id), { count: 1, paid: '12000.00', outstanding: '83000.00' });

    const { order: competingOrder } = await confirmedOrder('different payload concurrency');
    const competingRequestId = randomUUID();
    const competingBodies = [
      { amount: '10000.00', method: 'cash', request_id: competingRequestId },
      { amount: '12000.00', method: 'cash', request_id: competingRequestId },
    ];
    const competingResults = await Promise.all(competingBodies.map((body) => request(
      `/sales-orders/${competingOrder.id}/payments`,
      { token: tokens.sales, method: 'POST', body },
    )));
    assert.deepEqual(competingResults.map((item) => item.status).sort(), [201, 409]);
    assert.equal(
      competingResults.find((item) => item.status === 409).payload.message,
      'request_id already used for a different request',
    );
    const competingWinner = competingResults.find((item) => item.status === 201);
    assert.deepEqual(await paymentState(competingOrder.id), {
      count: 1,
      paid: competingWinner.data.amount,
      outstanding: (95000 - Number(competingWinner.data.amount)).toFixed(2),
    });

    const { order: incompleteOrder } = await confirmedOrder('incomplete idempotency response');
    const incompleteRequestId = randomUUID();
    const incompleteBody = { amount: '10000.00', method: 'cash', request_id: incompleteRequestId };
    const salesUser = await pool.query(
      'SELECT id FROM users WHERE email = $1',
      ['sales_officer@factoryone.com'],
    );
    await pool.query(
      `INSERT INTO idempotency_keys (user_id, request_id, request_hash, response)
       VALUES ($1, $2, $3, NULL)`,
      [
        salesUser.rows[0].id,
        incompleteRequestId,
        hashIdempotencyRequest('order_payment', incompleteOrder.id, incompleteBody),
      ],
    );
    const incompletePaymentBefore = await paymentState(incompleteOrder.id);
    const incompletePayment = await request(
      `/sales-orders/${incompleteOrder.id}/payments`,
      { token: tokens.sales, method: 'POST', body: incompleteBody },
    );
    assert.equal(incompletePayment.status, 409);
    assert.equal(
      incompletePayment.payload.message,
      'Idempotency key exists but has no completed response; manual reconciliation is required',
    );
    assert.deepEqual(await paymentState(incompleteOrder.id), incompletePaymentBefore);
    const incompletePaymentKey = await pool.query(
      'SELECT response FROM idempotency_keys WHERE user_id = $1 AND request_id = $2',
      [salesUser.rows[0].id, incompleteRequestId],
    );
    assert.equal(incompletePaymentKey.rowCount, 1);
    assert.equal(incompletePaymentKey.rows[0].response, null);

    const { order: conflictOrder } = await confirmedOrder('conflict');
    const conflictId = randomUUID();
    const conflictFirst = await request(`/sales-orders/${conflictOrder.id}/payments`, { token: tokens.sales, method: 'POST', body: { amount: '10000.00', method: 'cash', request_id: conflictId } });
    const conflictAgain = await request(`/sales-orders/${conflictOrder.id}/payments`, { token: tokens.sales, method: 'POST', body: { amount: '11000.00', method: 'cash', request_id: conflictId } });
    assert.equal(conflictFirst.status, 201); assert.equal(conflictAgain.status, 409);
    assert.equal(conflictAgain.payload.message, 'request_id already used for a different request');
    assert.deepEqual(await paymentState(conflictOrder.id), { count: 1, paid: '10000.00', outstanding: '85000.00' });

    const { order: retryOrder } = await confirmedOrder('retry');
    const retryId = randomUUID();
    const rejected = await request(`/sales-orders/${retryOrder.id}/payments`, { token: tokens.sales, method: 'POST', body: { amount: '95000.01', method: 'cash', request_id: retryId } });
    assert.equal(rejected.status, 409);
    const retried = await request(`/sales-orders/${retryOrder.id}/payments`, { token: tokens.sales, method: 'POST', body: { amount: '95000.00', method: 'cash', request_id: retryId } });
    assert.equal(retried.status, 201);
    assert.deepEqual(await paymentState(retryOrder.id), { count: 1, paid: '95000.00', outstanding: '0.00' });

    const { order: sharedOrder } = await confirmedOrder('user scope');
    const sharedId = randomUUID();
    const sharedBody = { amount: '10000.00', method: 'bank', request_id: sharedId };
    const salesPayment = await request(`/sales-orders/${sharedOrder.id}/payments`, { token: tokens.sales, method: 'POST', body: sharedBody });
    const managerPayment = await request(`/sales-orders/${sharedOrder.id}/payments`, { token: tokens.manager, method: 'POST', body: sharedBody });
    assert.equal(salesPayment.status, 201); assert.equal(managerPayment.status, 201);
    assert.notEqual(salesPayment.data.id, managerPayment.data.id);
    assert.deepEqual(await paymentState(sharedOrder.id), { count: 2, paid: '20000.00', outstanding: '75000.00' });

    const { order: legacyOrder } = await confirmedOrder('legacy');
    const legacy = await request(`/sales-orders/${legacyOrder.id}/payments`, { token: tokens.sales, method: 'POST', body: { amount: '5000.00', method: 'cash' } });
    assert.equal(legacy.status, 201);
    assert.deepEqual(await paymentState(legacyOrder.id), { count: 1, paid: '5000.00', outstanding: '90000.00' });
  });

  await t.test('customer receipt idempotency: replay, concurrency, conflicts, rollback, user scope, and legacy requests', async () => {
    async function customerWithOrder(label) {
      const customer = await createCustomer(tokens.sales, `Idempotent receipt ${label}`, '1000000.00');
      const order = await createOrder(tokens.sales, customer.id, chattogram.id, product12.id, '1');
      assert.equal((await confirm(tokens.sales, order.id)).status, 200);
      return { customer, order };
    }
    async function receiptState(customerId) {
      return (await pool.query(
        `SELECT (SELECT COUNT(*)::int FROM payment_receipts WHERE customer_id = $1) AS receipts,
                (SELECT COUNT(*)::int FROM payments WHERE customer_id = $1) AS payments,
                (SELECT COALESCE(SUM(total_amount - COALESCE(paid.amount, 0)), 0)::numeric(14,2)::text
                 FROM sales_orders o LEFT JOIN LATERAL (SELECT SUM(p.amount) AS amount FROM payments p WHERE p.order_id = o.id) paid ON TRUE
                 WHERE o.customer_id = $1 AND o.status = 'confirmed') AS outstanding`, [customerId],
      )).rows[0];
    }
    const { customer: replayCustomer } = await customerWithOrder('replay');
    const replayBody = { amount: '10000.00', method: 'bank', reference: 'RECEIPT-REPLAY', note: '  Same normalized note  ', request_id: randomUUID() };
    const first = await createReceipt(tokens.sales, replayCustomer.id, replayBody);
    const repeated = await createReceipt(tokens.sales, replayCustomer.id, { ...replayBody, note: 'Same normalized note' });
    assert.equal(first.status, 201); assert.equal(repeated.status, 201);
    assert.deepEqual(repeated.data, first.data);
    const replayNote = await pool.query('SELECT note FROM payment_receipts WHERE id = $1', [first.data.receipt.id]);
    assert.equal(replayNote.rows[0].note, 'Same normalized note');
    assert.deepEqual(await receiptState(replayCustomer.id), { receipts: 1, payments: 1, outstanding: '85000.00' });

    const { customer: concurrentCustomer } = await customerWithOrder('concurrent');
    const concurrentBody = { amount: '12000.00', method: 'cash', request_id: randomUUID() };
    const concurrent = await Promise.all([1, 2].map(() => createReceipt(tokens.sales, concurrentCustomer.id, concurrentBody)));
    assert.deepEqual(concurrent.map((item) => item.status), [201, 201]);
    assert.deepEqual(concurrent[0].data, concurrent[1].data);
    assert.deepEqual(await receiptState(concurrentCustomer.id), { receipts: 1, payments: 1, outstanding: '83000.00' });

    const { customer: competingCustomer } = await customerWithOrder('different payload concurrency');
    const competingRequestId = randomUUID();
    const competingBodies = [
      { amount: '10000.00', method: 'cash', request_id: competingRequestId },
      { amount: '12000.00', method: 'cash', request_id: competingRequestId },
    ];
    const competingResults = await Promise.all(competingBodies.map((body) => createReceipt(
      tokens.sales,
      competingCustomer.id,
      body,
    )));
    assert.deepEqual(competingResults.map((item) => item.status).sort(), [201, 409]);
    assert.equal(
      competingResults.find((item) => item.status === 409).payload.message,
      'request_id already used for a different request',
    );
    const competingWinner = competingResults.find((item) => item.status === 201);
    assert.deepEqual(await receiptState(competingCustomer.id), {
      receipts: 1,
      payments: 1,
      outstanding: (95000 - Number(competingWinner.data.receipt.amount)).toFixed(2),
    });

    const { customer: incompleteCustomer } = await customerWithOrder('incomplete idempotency response');
    const incompleteRequestId = randomUUID();
    const incompleteBody = {
      amount: '10000.00',
      method: 'cash',
      reference: 'INCOMPLETE-RESPONSE',
      note: 'Must not be processed again',
      request_id: incompleteRequestId,
    };
    const incompleteHash = hashIdempotencyRequest('customer_receipt', incompleteCustomer.id, incompleteBody);
    const salesUser = await pool.query(
      'SELECT id FROM users WHERE email = $1',
      ['sales_officer@factoryone.com'],
    );
    await pool.query(
      `INSERT INTO idempotency_keys (user_id, request_id, request_hash, response)
       VALUES ($1, $2, $3, NULL)`,
      [salesUser.rows[0].id, incompleteRequestId, incompleteHash],
    );
    const incompleteReceiptBefore = await receiptState(incompleteCustomer.id);
    const incompleteReceipt = await createReceipt(tokens.sales, incompleteCustomer.id, incompleteBody);
    assert.equal(incompleteReceipt.status, 409);
    assert.equal(
      incompleteReceipt.payload.message,
      'Idempotency key exists but has no completed response; manual reconciliation is required',
    );
    assert.deepEqual(await receiptState(incompleteCustomer.id), incompleteReceiptBefore);
    const incompleteReceiptKey = await pool.query(
      'SELECT response FROM idempotency_keys WHERE user_id = $1 AND request_id = $2',
      [salesUser.rows[0].id, incompleteRequestId],
    );
    assert.equal(incompleteReceiptKey.rowCount, 1);
    assert.equal(incompleteReceiptKey.rows[0].response, null);

    const { customer: conflictCustomer } = await customerWithOrder('conflict');
    const conflictId = randomUUID();
    const conflictFirst = await createReceipt(tokens.sales, conflictCustomer.id, { amount: '10000.00', method: 'cash', request_id: conflictId });
    const conflictAgain = await createReceipt(tokens.sales, conflictCustomer.id, { amount: '11000.00', method: 'cash', request_id: conflictId });
    assert.equal(conflictFirst.status, 201); assert.equal(conflictAgain.status, 409);
    assert.equal(conflictAgain.payload.message, 'request_id already used for a different request');
    assert.deepEqual(await receiptState(conflictCustomer.id), { receipts: 1, payments: 1, outstanding: '85000.00' });

    const { customer: noteConflictCustomer } = await customerWithOrder('note conflict');
    const noteConflictId = randomUUID();
    const noteConflictFirst = await createReceipt(tokens.sales, noteConflictCustomer.id, {
      amount: '10000.00', method: 'cash', note: 'Original note', request_id: noteConflictId,
    });
    const noteConflictAgain = await createReceipt(tokens.sales, noteConflictCustomer.id, {
      amount: '10000.00', method: 'cash', note: 'Changed note', request_id: noteConflictId,
    });
    assert.equal(noteConflictFirst.status, 201);
    assert.equal(noteConflictAgain.status, 409);
    assert.equal(noteConflictAgain.payload.message, 'request_id already used for a different request');
    assert.deepEqual(await receiptState(noteConflictCustomer.id), { receipts: 1, payments: 1, outstanding: '85000.00' });

    const { customer: retryCustomer } = await customerWithOrder('retry');
    const retryId = randomUUID();
    const rejected = await createReceipt(tokens.sales, retryCustomer.id, { amount: '95000.01', method: 'cash', request_id: retryId });
    assert.equal(rejected.status, 409);
    const failedIdempotencyKey = await pool.query(
      `SELECT 1 FROM idempotency_keys
       WHERE user_id = (SELECT id FROM users WHERE email = 'sales_officer@factoryone.com')
         AND request_id = $1`,
      [retryId],
    );
    assert.equal(failedIdempotencyKey.rowCount, 0);
    const retried = await createReceipt(tokens.sales, retryCustomer.id, { amount: '95000.00', method: 'cash', request_id: retryId });
    assert.equal(retried.status, 201);
    assert.deepEqual(await receiptState(retryCustomer.id), { receipts: 1, payments: 1, outstanding: '0.00' });

    const { customer: sharedCustomer } = await customerWithOrder('user scope');
    const sharedId = randomUUID();
    const sharedBody = { amount: '10000.00', method: 'cash', request_id: sharedId };
    const salesReceipt = await createReceipt(tokens.sales, sharedCustomer.id, sharedBody);
    const managerReceipt = await createReceipt(tokens.manager, sharedCustomer.id, sharedBody);
    assert.equal(salesReceipt.status, 201); assert.equal(managerReceipt.status, 201);
    assert.notEqual(salesReceipt.data.receipt.id, managerReceipt.data.receipt.id);
    assert.deepEqual(await receiptState(sharedCustomer.id), { receipts: 2, payments: 2, outstanding: '75000.00' });

    const { customer: legacyCustomer } = await customerWithOrder('legacy');
    const legacy = await createReceipt(tokens.sales, legacyCustomer.id, { amount: '5000.00', method: 'cash' });
    assert.equal(legacy.status, 201);
    assert.deepEqual(await receiptState(legacyCustomer.id), { receipts: 1, payments: 1, outstanding: '90000.00' });
  });

  await t.test('customer totals count confirmed orders only and reconcile with payments', async () => {
    const customer = await createCustomer(tokens.sales, 'Integration Customer Totals Customer', '1000000.00');
    const paidOrder = await createOrder(tokens.sales, customer.id, chattogram.id, product12.id, '1');
    const paidConfirmation = await confirm(tokens.sales, paidOrder.id, {
      initial_payment: { amount: '95000.00', method: 'cash' },
    });
    assert.equal(paidConfirmation.status, 200, JSON.stringify(paidConfirmation.payload));

    const unpaidOrder = await createOrder(tokens.sales, customer.id, chattogram.id, product12.id, '1');
    assert.equal((await confirm(tokens.sales, unpaidOrder.id)).status, 200);
    const draftOrder = await createOrder(tokens.sales, customer.id, chattogram.id, product12.id, '1');
    const cancelledOrder = await createOrder(tokens.sales, customer.id, chattogram.id, product12.id, '1');
    const cancelled = await request(`/sales-orders/${cancelledOrder.id}/cancel`, {
      token: tokens.sales, method: 'POST', body: {},
    });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.payload));
    assert.equal(cancelled.data.status, 'cancelled');

    const detail = await request(`/customers/${customer.id}`, { token: tokens.sales });
    assert.equal(detail.status, 200, JSON.stringify(detail.payload));
    assert.equal(detail.data.total_ordered, '190000.00');
    assert.equal(detail.data.total_paid, '95000.00');
    assert.equal(detail.data.outstanding, '95000.00');
    assert.equal(Number(detail.data.total_ordered) - Number(detail.data.total_paid), Number(detail.data.outstanding));
    assert.equal(draftOrder.status, 'draft');
  });

  await t.test('customer dues are role-scoped, payment-safe, filterable, and sorted before pagination', async () => {
    const suffix = randomUUID();
    const email = `integration_sales2_${suffix}@factoryone.com`;
    const secondOfficer = await pool.query(
      `INSERT INTO users (full_name, email, password_hash, role, department_id)
       SELECT 'Integration Sales Officer 2', $1, password_hash, 'sales_officer', department_id
       FROM users WHERE email = 'sales_officer@factoryone.com' RETURNING id`, [email],
    );
    const secondLogin = await request('/auth/login', { method: 'POST', body: { email, password: integrationPassword } });
    assert.equal(secondLogin.status, 200, JSON.stringify(secondLogin.payload));
    const secondToken = secondLogin.data.token;
    const officers = await pool.query(
      `SELECT id, email FROM users WHERE email = ANY($1::text[])`,
      [['sales_officer@factoryone.com', email]],
    );
    const salesId = officers.rows.find((row) => row.email === 'sales_officer@factoryone.com').id;
    const secondId = secondOfficer.rows[0].id;
    const customers = {};
    for (const [key, credit] of [['shared', '250.00'], ['second', '100.00'], ['third', '1000.00'], ['empty', '500.00']]) {
      customers[key] = await createCustomer(tokens.sales, `Integration Dues ${suffix} ${key}`, credit);
      customers[key].phone = `+880${suffix.replace(/\D/g, '').slice(0, 10)}${key}`;
      await pool.query('UPDATE customers SET phone = $2 WHERE id = $1', [customers[key].id, customers[key].phone]);
    }
    const orderRows = await pool.query(
      `INSERT INTO sales_orders (customer_id, warehouse_id, status, total_amount, created_by, confirmed_at)
       VALUES
         ($1, $2, 'confirmed', 100, $4, NOW()),
         ($1, $2, 'confirmed', 200, $5, NOW()),
         ($1, $2, 'draft', 999, $4, NULL),
         ($1, $2, 'cancelled', 888, $5, NOW()),
         ($3, $2, 'confirmed', 50, $4, NOW()),
         ($6, $2, 'confirmed', 150, $4, NOW()),
         ($7, $2, 'draft', 400, $4, NULL),
         ($7, $2, 'cancelled', 300, $5, NOW())
       RETURNING id, customer_id, status, total_amount, created_by`,
      [customers.shared.id, chattogram.id, customers.second.id, salesId, secondId, customers.third.id, customers.empty.id],
    );
    const rows = orderRows.rows;
    const firstOrder = rows.find((row) => row.customer_id === customers.shared.id && row.created_by === salesId && row.status === 'confirmed');
    const secondOrder = rows.find((row) => row.customer_id === customers.shared.id && row.created_by === secondId && row.status === 'confirmed');
    await pool.query(
      `INSERT INTO payments (order_id, customer_id, amount, method, received_by)
       VALUES ($1, $2, 10, 'cash', $3), ($1, $2, 15, 'cash', $3)`,
      [firstOrder.id, customers.shared.id, salesId],
    );

    const sharedForSales = await request(`/customers/${customers.shared.id}`, { token: tokens.sales });
    assert.equal(sharedForSales.status, 200, JSON.stringify(sharedForSales.payload));
    assert.equal(sharedForSales.data.outstanding, '275.00');
    assert.equal(sharedForSales.data.my_outstanding, '75.00');
    assert.equal(sharedForSales.data.available_credit, '-25.00');
    const sharedForSecond = await request(`/customers/${customers.shared.id}`, { token: secondToken });
    assert.equal(sharedForSecond.data.my_outstanding, '200.00');
    const sharedForManager = await request(`/customers/${customers.shared.id}`, { token: tokens.manager });
    assert.equal(sharedForManager.data.outstanding, '275.00');
    assert.equal(sharedForManager.data.my_outstanding, '275.00');

    const filtered = await request(`/customers?search=${encodeURIComponent(`Integration Dues ${suffix}`)}&has_dues=true`, { token: tokens.sales });
    assert.equal(filtered.status, 200, JSON.stringify(filtered.payload));
    assert.equal(filtered.data.total, 3);
    assert.deepEqual(filtered.data.items.map((item) => item.my_outstanding).sort(), ['150.00', '50.00', '75.00']);
    assert.ok(filtered.data.items.every((item) => item.id !== customers.empty.id));

    const sortedFirst = await request(`/customers?search=${encodeURIComponent(`Integration Dues ${suffix}`)}&sort=dues&limit=2&page=1`, { token: tokens.sales });
    const sortedSecond = await request(`/customers?search=${encodeURIComponent(`Integration Dues ${suffix}`)}&sort=dues&limit=2&page=2`, { token: tokens.sales });
    assert.deepEqual(sortedFirst.data.items.map((item) => item.id), [customers.third.id, customers.shared.id]);
    assert.deepEqual(sortedSecond.data.items.map((item) => item.id), [customers.second.id, customers.empty.id]);
    assert.equal(sortedFirst.data.total, 4);
    assert.equal(sortedSecond.data.total, 4);

    const byName = await request(`/customers?search=${encodeURIComponent(`Integration Dues ${suffix} shared`)}`, { token: tokens.sales });
    assert.equal(byName.data.total, 1);
    assert.equal(byName.data.items[0].id, customers.shared.id);
    const byPhone = await request(`/customers?search=${encodeURIComponent(customers.shared.phone)}`, { token: tokens.sales });
    assert.equal(byPhone.data.total, 1);
    assert.equal(byPhone.data.items[0].id, customers.shared.id);
    for (const query of ['has_dues=maybe', 'sort=amount']) {
      assert.equal((await request(`/customers?${query}`, { token: tokens.sales })).status, 400);
    }
    const listedShared = (await request(`/customers?search=${encodeURIComponent(`Integration Dues ${suffix} shared`)}`, { token: tokens.sales })).data.items[0];
    assert.equal(listedShared.outstanding, sharedForSales.data.outstanding);
    assert.equal(listedShared.my_outstanding, sharedForSales.data.my_outstanding);
    assert.equal(listedShared.available_credit, sharedForSales.data.available_credit);
  });

  await t.test('customer receipt allocates oldest-first and exact settlement clears open balances', async () => {
    const customer = await createCustomer(tokens.sales, 'Integration Receipt Allocation Customer', '1000000.00');
    const orders = [];
    for (let index = 0; index < 3; index += 1) {
      const order = await createOrder(tokens.sales, customer.id, chattogram.id, product12.id, '1');
      assert.equal((await confirm(tokens.sales, order.id)).status, 200);
      orders.push(order);
    }

    const before = await request(`/customers/${customer.id}/open-orders`, { token: tokens.sales });
    assert.equal(before.status, 200, JSON.stringify(before.payload));
    assert.deepEqual(before.data.items.map((item) => item.id), orders.map((order) => order.id));
    assert.equal(before.data.total_outstanding, '285000.00');

    const partial = await createReceipt(tokens.sales, customer.id, { amount: '142500.00', method: 'bank', reference: 'ALLOC-PARTIAL' });
    assert.equal(partial.status, 201, JSON.stringify(partial.payload));
    assert.deepEqual(partial.data.allocations.map(({ order_id, applied }) => [order_id, applied]), [
      [orders[0].id, '95000.00'], [orders[1].id, '47500.00'],
    ]);
    assert.equal(partial.data.customer_outstanding_after, '142500.00');
    const receiptPayments = await pool.query(
      `SELECT COUNT(*)::int AS count, COALESCE(SUM(amount), 0)::numeric(14,2)::text AS amount
       FROM payments WHERE receipt_id = $1`, [partial.data.receipt.id],
    );
    assert.equal(receiptPayments.rows[0].count, 2);
    assert.equal(receiptPayments.rows[0].amount, partial.data.receipt.amount);

    const paymentList = await request(`/payments?order_id=${orders[0].id}`, { token: tokens.sales });
    assert.equal(paymentList.data.items[0].receipt_no, partial.data.receipt.receipt_no);
    const ledger = await request(`/customers/${customer.id}/ledger`, { token: tokens.sales });
    assert.ok(ledger.data.items.some((item) => item.event_type === 'payment' && item.receipt_no === partial.data.receipt.receipt_no));

    const settled = await createReceipt(tokens.sales, customer.id, { amount: '142500.00', method: 'cash' });
    assert.equal(settled.status, 201, JSON.stringify(settled.payload));
    assert.equal(settled.data.customer_outstanding_after, '0.00');
    assert.deepEqual(settled.data.allocations.map(({ order_id, applied }) => [order_id, applied]), [
      [orders[1].id, '47500.00'], [orders[2].id, '95000.00'],
    ]);
    const after = await request(`/customers/${customer.id}/open-orders`, { token: tokens.sales });
    assert.deepEqual(after.data, { items: [], total_outstanding: '0.00' });
  });

  await t.test('open orders exclude draft and cancelled orders', async () => {
    const customer = await createCustomer(tokens.sales, 'Integration Receipt Order Status Customer', '1000000.00');
    const confirmed = await createOrder(tokens.sales, customer.id, chattogram.id, product12.id, '1');
    assert.equal((await confirm(tokens.sales, confirmed.id)).status, 200);
    const draft = await createOrder(tokens.sales, customer.id, chattogram.id, product12.id, '1');
    const cancelled = await createOrder(tokens.sales, customer.id, chattogram.id, product12.id, '1');
    assert.equal((await request(`/sales-orders/${cancelled.id}/cancel`, { token: tokens.sales, method: 'POST', body: {} })).status, 200);

    const open = await request(`/customers/${customer.id}/open-orders`, { token: tokens.sales });
    assert.equal(open.status, 200);
    assert.deepEqual(open.data.items.map((order) => order.id), [confirmed.id]);
    assert.equal(draft.status, 'draft');
  });

  await t.test('receipt authorization and sales officer scoping match existing payment access', async () => {
    const customer = await createCustomer(tokens.sales, 'Integration Receipt Scope Customer', '1000000.00');
    const salesOrder = await createOrder(tokens.sales, customer.id, chattogram.id, product12.id, '1');
    const managerOrder = await createOrder(tokens.manager, customer.id, chattogram.id, product12.id, '1');
    assert.equal((await confirm(tokens.sales, salesOrder.id)).status, 200);
    assert.equal((await confirm(tokens.manager, managerOrder.id)).status, 200);

    const salesOpen = await request(`/customers/${customer.id}/open-orders`, { token: tokens.sales });
    const managerOpen = await request(`/customers/${customer.id}/open-orders`, { token: tokens.manager });
    assert.deepEqual(salesOpen.data.items.map((order) => order.id), [salesOrder.id]);
    assert.deepEqual(managerOpen.data.items.map((order) => order.id), [salesOrder.id, managerOrder.id]);
    const salesReceipt = await createReceipt(tokens.sales, customer.id, { amount: '95000.00', method: 'cash' });
    assert.deepEqual(salesReceipt.data.allocations.map((allocation) => allocation.order_id), [salesOrder.id]);
    const warehouseList = await request(`/customers/${customer.id}/open-orders`, { token: tokens.warehouse });
    const warehouseReceipt = await createReceipt(tokens.warehouse, customer.id, { amount: '1.00', method: 'cash' });
    assert.equal(warehouseList.status, 403);
    assert.equal(warehouseReceipt.status, 403);
  });

  await t.test('receipt overpayment is rejected without writing receipt or payment rows', async () => {
    const customer = await createCustomer(tokens.sales, 'Integration Receipt Overpay Customer', '1000000.00');
    const order = await createOrder(tokens.sales, customer.id, chattogram.id, product12.id, '1');
    assert.equal((await confirm(tokens.sales, order.id)).status, 200);
    const before = await pool.query(
      `SELECT (SELECT COUNT(*) FROM payment_receipts WHERE customer_id = $1)::int AS receipts,
              (SELECT COUNT(*) FROM payments WHERE customer_id = $1)::int AS payments`, [customer.id],
    );
    const result = await createReceipt(tokens.sales, customer.id, { amount: '95000.01', method: 'cash' });
    assert.equal(result.status, 409);
    assert.deepEqual(result.data, { open_balance: '95000.00', requested: '95000.01' });
    const after = await pool.query(
      `SELECT (SELECT COUNT(*) FROM payment_receipts WHERE customer_id = $1)::int AS receipts,
              (SELECT COUNT(*) FROM payments WHERE customer_id = $1)::int AS payments`, [customer.id],
    );
    assert.deepEqual(after.rows[0], before.rows[0]);
  });

  await t.test('receipt validation rejects invalid formats and JSON numeric amounts', async () => {
    const customer = await createCustomer(tokens.sales, 'Integration Receipt Validation Customer', '1000000.00');
    const order = await createOrder(tokens.sales, customer.id, chattogram.id, product12.id, '1');
    assert.equal((await confirm(tokens.sales, order.id)).status, 200);
    for (const amount of ['0', '-5', '1.234', 1]) {
      const result = await createReceipt(tokens.sales, customer.id, { amount, method: 'cash' });
      assert.equal(result.status, 400, `${JSON.stringify(amount)} should be rejected`);
      assert.ok(Array.isArray(result.payload.data.errors));
    }
    const nullNote = await createReceipt(tokens.sales, customer.id, {
      amount: '1000.00', method: 'cash', note: null, request_id: randomUUID(),
    });
    assert.equal(nullNote.status, 400);
  });

  await t.test('receipt note normalization distinguishes omitted from blank and replays normalized blanks', async () => {
    const customer = await createCustomer(tokens.sales, 'Integration Receipt Note Normalization Customer', '1000000.00');
    const order = await createOrder(tokens.sales, customer.id, chattogram.id, product12.id, '1');
    assert.equal((await confirm(tokens.sales, order.id)).status, 200);

    const omittedNoteId = randomUUID();
    const omittedNote = await createReceipt(tokens.sales, customer.id, {
      amount: '1000.00', method: 'cash', request_id: omittedNoteId,
    });
    assert.equal(omittedNote.status, 201);
    const omittedNoteRow = await pool.query('SELECT note FROM payment_receipts WHERE id = $1', [omittedNote.data.receipt.id]);
    assert.equal(omittedNoteRow.rows[0].note, null);
    const emptyNoteConflict = await createReceipt(tokens.sales, customer.id, {
      amount: '1000.00', method: 'cash', note: '', request_id: omittedNoteId,
    });
    assert.equal(emptyNoteConflict.status, 409);

    const emptyNoteId = randomUUID();
    const emptyNote = await createReceipt(tokens.sales, customer.id, {
      amount: '1000.00', method: 'cash', note: '', request_id: emptyNoteId,
    });
    assert.equal(emptyNote.status, 201);
    const whitespaceNoteRetry = await createReceipt(tokens.sales, customer.id, {
      amount: '1000.00', method: 'cash', note: '   ', request_id: emptyNoteId,
    });
    assert.equal(whitespaceNoteRetry.status, 201);
    assert.deepEqual(whitespaceNoteRetry.data, emptyNote.data);
    const emptyNoteRow = await pool.query('SELECT note FROM payment_receipts WHERE id = $1', [emptyNote.data.receipt.id]);
    assert.equal(emptyNoteRow.rows[0].note, '');
  });

  await t.test('concurrent receipts cannot over-allocate a customer balance', async () => {
    const customer = await createCustomer(tokens.sales, 'Integration Concurrent Receipts Customer', '1000000.00');
    for (let index = 0; index < 2; index += 1) {
      const order = await createOrder(tokens.sales, customer.id, chattogram.id, product12.id, '1');
      assert.equal((await confirm(tokens.sales, order.id)).status, 200);
    }
    const results = await Promise.all([
      createReceipt(tokens.sales, customer.id, { amount: '120000.00', method: 'cash', reference: 'CONCURRENT-A' }),
      createReceipt(tokens.sales, customer.id, { amount: '120000.00', method: 'bank', reference: 'CONCURRENT-B' }),
    ]);
    assert.deepEqual(results.map((result) => result.status).sort(), [201, 409]);
    const balances = await pool.query(
      `SELECT COALESCE(SUM(paid.amount), 0)::numeric(14,2)::text AS paid,
              COALESCE(SUM(o.total_amount), 0)::numeric(14,2)::text AS total,
              BOOL_AND(o.total_amount >= COALESCE(paid.amount, 0)) AS never_overpaid
       FROM sales_orders o
       LEFT JOIN LATERAL (SELECT SUM(p.amount) AS amount FROM payments p WHERE p.order_id = o.id) paid ON TRUE
       WHERE o.customer_id = $1 AND o.status = 'confirmed'`, [customer.id],
    );
    assert.equal(balances.rows[0].paid, '120000.00');
    assert.equal(balances.rows[0].total, '190000.00');
    assert.equal(balances.rows[0].never_overpaid, true);
  });

  await t.test('receipt allocation respects payments recorded through the single-order endpoint', async () => {
    const customer = await createCustomer(tokens.sales, 'Integration Mixed Payment Customer', '1000000.00');
    const first = await createOrder(tokens.sales, customer.id, chattogram.id, product12.id, '1');
    const second = await createOrder(tokens.sales, customer.id, chattogram.id, product12.id, '1');
    assert.equal((await confirm(tokens.sales, first.id)).status, 200);
    assert.equal((await confirm(tokens.sales, second.id)).status, 200);
    const oldPayment = await request(`/sales-orders/${first.id}/payments`, {
      token: tokens.sales, method: 'POST', body: { amount: '20000.00', method: 'mobile' },
    });
    assert.equal(oldPayment.status, 201);
    const receipt = await createReceipt(tokens.sales, customer.id, { amount: '80000.00', method: 'cash' });
    assert.equal(receipt.status, 201, JSON.stringify(receipt.payload));
    assert.deepEqual(receipt.data.allocations.map(({ order_id, applied }) => [order_id, applied]), [
      [first.id, '75000.00'], [second.id, '5000.00'],
    ]);
    const firstOrderPayments = await request(`/payments?order_id=${first.id}`, { token: tokens.sales });
    assert.deepEqual(firstOrderPayments.data.items.map((payment) => payment.receipt_no), [receipt.data.receipt.receipt_no, null]);
  });

  await t.test('insufficient stock returns 409 without changing Dhaka stock', async () => {
    const before = await getStock(tokens.warehouse, dhaka.id, product10.id);
    assert.equal(before, '12.000');
    const customer = await createCustomer(tokens.sales, 'Integration Insufficient Stock Customer', '10000000.00');
    const order = await createOrder(tokens.sales, customer.id, dhaka.id, product10.id, '20');
    const result = await confirm(tokens.sales, order.id);
    assert.equal(result.status, 409);
    assert.equal(result.data.shortages[0].available, '12.000');
    assert.equal(await getStock(tokens.warehouse, dhaka.id, product10.id), before);
  });

  await t.test('full initial payment confirms a zero-credit customer order', async () => {
    const customer = await createCustomer(tokens.sales, 'Integration Cash Sale Customer', '0.00');
    const order = await createOrder(tokens.sales, customer.id, chattogram.id, product12.id, '1');
    const result = await confirm(tokens.sales, order.id, { initial_payment: { amount: 95000, method: 'cash' } });
    assert.equal(result.status, 200, JSON.stringify(result.payload));
    assert.equal(result.data.status, 'confirmed');
    assert.equal(result.data.paid_amount, '95000.00');
    assert.equal(result.data.outstanding_amount, '0.00');
    const payments = await request(`/payments?order_id=${order.id}`, { token: tokens.sales });
    assert.equal(payments.data.items.length, 1);
    assert.equal(payments.data.items[0].method, 'cash');
  });

  await t.test('partial initial payment checks credit against the unpaid remainder', async () => {
    const customer = await createCustomer(tokens.sales, 'Integration Partial Initial Payment Customer', '50000.00');
    const order = await createOrder(tokens.sales, customer.id, chattogram.id, product12.id, '1');
    const result = await confirm(tokens.sales, order.id, {
      initial_payment: { amount: 45000, method: 'mobile', reference: 'INITIAL-01' },
    });
    assert.equal(result.status, 200, JSON.stringify(result.payload));
    assert.equal(result.data.paid_amount, '45000.00');
    assert.equal(result.data.outstanding_amount, '50000.00');
  });

  await t.test('confirm accepts payment amount strings and whole JSON numbers', async () => {
    for (const amount of ['50000.00', 50000]) {
      const customer = await createCustomer(tokens.sales, `Integration Payment Amount ${String(amount)}`, '45000.00');
      const order = await createOrder(tokens.sales, customer.id, chattogram.id, product12.id, '1');
      const result = await confirm(tokens.sales, order.id, { initial_payment: { amount, method: 'cash' } });
      assert.equal(result.status, 200, JSON.stringify(result.payload));
      assert.equal(result.data.paid_amount, '50000.00');
      assert.equal(result.data.outstanding_amount, '45000.00');
    }
  });

  await t.test('confirm rejects invalid initial payment amount formats', async () => {
    for (const amount of [50000.123, '0', -5]) {
      const customer = await createCustomer(tokens.sales, `Integration Invalid Initial Amount ${String(amount)}`, '1000000.00');
      const order = await createOrder(tokens.sales, customer.id, chattogram.id, product12.id, '1');
      const result = await confirm(tokens.sales, order.id, { initial_payment: { amount, method: 'cash' } });
      assert.equal(result.status, 400, `${String(amount)}: ${JSON.stringify(result.payload)}`);
      assert.equal(result.payload.success, false);
      assert.equal(result.payload.message, 'Invalid body');
      assert.equal(result.payload.data.errors.length, 1);
      assert.deepEqual(result.payload.data.errors[0].field, 'initial_payment.amount');
      assert.equal(typeof result.payload.data.errors[0].message, 'string');
      const detail = await request(`/sales-orders/${order.id}`, { token: tokens.sales });
      assert.equal(detail.data.status, 'draft');
      assert.equal(detail.data.paid_amount, '0.00');
    }
  });

  await t.test('initial payment above total is rejected without changing stock', async () => {
    const customer = await createCustomer(tokens.sales, 'Integration Excess Initial Payment Customer', '100000.00');
    const order = await createOrder(tokens.sales, customer.id, chattogram.id, product12.id, '1');
    const before = await getStock(tokens.warehouse, chattogram.id, product12.id);
    const result = await confirm(tokens.sales, order.id, { initial_payment: { amount: 95000.01, method: 'bank' } });
    assert.equal(result.status, 409);
    assert.match(result.payload.message, /Initial payment exceeds/);
    assert.equal(await getStock(tokens.warehouse, chattogram.id, product12.id), before);
  });

  await t.test('insufficient stock with initial payment creates no payment row', async () => {
    const customer = await createCustomer(tokens.sales, 'Integration Initial Payment Shortage Customer', '10000000.00');
    const order = await createOrder(tokens.sales, customer.id, dhaka.id, product10.id, '20');
    const result = await confirm(tokens.sales, order.id, { initial_payment: { amount: 100, method: 'cash' } });
    assert.equal(result.status, 409);
    assert.ok(result.data.shortages);
    const payments = await request(`/payments?order_id=${order.id}`, { token: tokens.sales });
    assert.equal(payments.data.items.length, 0);
  });

  await t.test('confirm without a body retains normal confirmation behavior', async () => {
    const customer = await createCustomer(tokens.sales, 'Integration No Body Confirm Customer', '1000000.00');
    const order = await createOrder(tokens.sales, customer.id, chattogram.id, product12.id, '1');
    const result = await confirm(tokens.sales, order.id);
    assert.equal(result.status, 200, JSON.stringify(result.payload));
    assert.equal(result.data.paid_amount, '0.00');
    assert.equal(result.data.outstanding_amount, '95000.00');
  });

  let concurrencyWarehouseCustomer;
  let concurrencyStarter;
  let concurrencyWinnerId;

  await t.test('concurrency: only one 70-tonne order confirms against 100 tonnes', async () => {
    concurrencyWarehouseCustomer = await createCustomer(tokens.sales, 'Integration Concurrency Customer', '50000000.00');
    concurrencyStarter = await createOrder(tokens.sales, concurrencyWarehouseCustomer.id, chattogram.id, product16.id, '25');
    const starterConfirm = await confirm(tokens.sales, concurrencyStarter.id);
    assert.equal(starterConfirm.status, 200, JSON.stringify(starterConfirm.payload));
    assert.equal(await getStock(tokens.warehouse, chattogram.id, product16.id), '100.000');

    const orderA = await createOrder(tokens.sales, concurrencyWarehouseCustomer.id, chattogram.id, product16.id, '70');
    const orderB = await createOrder(tokens.sales, concurrencyWarehouseCustomer.id, chattogram.id, product16.id, '70');
    const results = await Promise.all([confirm(tokens.sales, orderA.id), confirm(tokens.sales, orderB.id)]);
    assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
    const rejected = results.find((result) => result.status === 409);
    assert.equal(rejected.data.shortages[0].available, '30.000');
    assert.equal(await getStock(tokens.warehouse, chattogram.id, product16.id), '30.000');
    const winner = results[0].status === 200 ? orderA : orderB;
    concurrencyWinnerId = winner.id;
  });

  await t.test('cancelling an unpaid confirmed order restores stock and records sale_cancel', async () => {
    const beforeMovements = await getMovements(tokens.warehouse, chattogram.id, product16.id);
    const cancelResult = await request(`/sales-orders/${concurrencyWinnerId}/cancel`, { token: tokens.sales, method: 'POST', body: {} });
    assert.equal(cancelResult.status, 200, JSON.stringify(cancelResult.payload));
    assert.equal(cancelResult.data.status, 'cancelled');
    assert.equal(await getStock(tokens.warehouse, chattogram.id, product16.id), '100.000');
    const movements = await getMovements(tokens.warehouse, chattogram.id, product16.id);
    const cancelRows = movements.filter((movement) => movement.movement_type === 'sale_cancel' && movement.reference_id === concurrencyWinnerId);
    assert.equal(cancelRows.length, 1);
    assert.equal(cancelRows[0].balance_after, '100.000');
    assert.ok(beforeMovements.some((movement) => movement.movement_type === 'sale'));

    const starterCancel = await request(`/sales-orders/${concurrencyStarter.id}/cancel`, { token: tokens.sales, method: 'POST', body: {} });
    assert.equal(starterCancel.status, 200, JSON.stringify(starterCancel.payload));
    assert.equal(await getStock(tokens.warehouse, chattogram.id, product16.id), '125.000');
  });

  await t.test('role permissions reject unauthorized writes', async () => {
    const employeeOrder = await request('/sales-orders', {
      token: tokens.employee, method: 'POST',
      body: { customer_id: happyCustomer.id, warehouse_id: chattogram.id, items: [{ product_id: product12.id, quantity: '1' }] },
    });
    assert.equal(employeeOrder.status, 403);

    const warehousePayment = await request('/sales-orders/1/payments', {
      token: tokens.warehouse, method: 'POST', body: { amount: '1.00', method: 'cash' },
    });
    assert.equal(warehousePayment.status, 403);

    const salesStockIn = await request('/stock/in', {
      token: tokens.sales, method: 'POST', body: { warehouse_id: chattogram.id, product_id: product12.id, quantity: '1' },
    });
    assert.equal(salesStockIn.status, 403);
  });

  await t.test('credit limit blocks confirmation when outstanding would exceed the limit', async () => {
    const customer = await createCustomer(tokens.sales, 'Integration Low Credit Customer', '1000000.00');
    const order = await createOrder(tokens.sales, customer.id, chattogram.id, product12.id, '11');
    assert.equal(order.total_amount, '1045000.00');
    const before = await getStock(tokens.warehouse, chattogram.id, product12.id);
    const result = await confirm(tokens.sales, order.id);
    assert.equal(result.status, 409);
    assert.equal(result.data.credit_limit, '1000000.00');
    assert.equal(result.data.outstanding, '0.00');
    assert.equal(result.data.order_total, '1045000.00');
    assert.equal(await getStock(tokens.warehouse, chattogram.id, product12.id), before);
  });

  async function createTransfer(token, fromWarehouseId, toWarehouseId, items, note) {
    const result = await request('/stock-transfers', {
      token, method: 'POST', body: {
        from_warehouse_id: fromWarehouseId,
        to_warehouse_id: toWarehouseId,
        items,
        ...(note ? { note } : {}),
      },
    });
    assert.equal(result.status, 201, JSON.stringify(result.payload));
    return result.data;
  }
  async function decide(token, approvalId, decision, comment) {
    return request(`/approvals/${approvalId}/decision`, {
      token, method: 'POST', body: { decision, ...(comment === undefined ? {} : { comment }) },
    });
  }

  await t.test('stock transfer approval, rejection, shortages, visibility, cancel, and concurrency', async () => {
    await pool.query('UPDATE warehouse_stock SET quantity = 240 WHERE warehouse_id = $1 AND product_id = $2', [chattogram.id, product12.id]);
    await pool.query('UPDATE warehouse_stock SET quantity = 85 WHERE warehouse_id = $1 AND product_id = $2', [dhaka.id, product12.id]);
    const beforeFrom = await getStock(tokens.warehouse, chattogram.id, product12.id);
    const beforeTo = await getStock(tokens.warehouse, dhaka.id, product12.id);
    assert.equal(beforeFrom, '240.000');
    assert.equal(beforeTo, '85.000');

    const transferCountsBefore = await pool.query(
      `SELECT (SELECT COUNT(*)::int FROM stock_transfers) AS transfers,
              (SELECT COUNT(*)::int FROM stock_transfer_items) AS items`,
    );
    const overStockTransfer = await request('/stock-transfers', {
      token: tokens.warehouse, method: 'POST', body: {
        from_warehouse_id: chattogram.id, to_warehouse_id: dhaka.id,
        items: [{ product_id: product12.id, quantity: '241' }],
      },
    });
    assert.equal(overStockTransfer.status, 409, JSON.stringify(overStockTransfer.payload));
    assert.deepEqual(overStockTransfer.data.shortages, [{
      product_id: product12.id, product_name: 'TMT Bar 12mm', requested: '241.000', available: '240.000',
    }]);
    const transferCountsAfter = await pool.query(
      `SELECT (SELECT COUNT(*)::int FROM stock_transfers) AS transfers,
              (SELECT COUNT(*)::int FROM stock_transfer_items) AS items`,
    );
    assert.deepEqual(transferCountsAfter.rows[0], transferCountsBefore.rows[0]);

    const happy = await createTransfer(tokens.warehouse, chattogram.id, dhaka.id, [
      { product_id: product12.id, quantity: '30' },
    ], 'Integration approval transfer');
    assert.equal(happy.status, 'pending');
    assert.equal(await getStock(tokens.warehouse, chattogram.id, product12.id), beforeFrom, 'pending transfers do not reserve stock');
    const managerNotifications = await request('/notifications', { token: tokens.manager });
    assert.ok(managerNotifications.data.items.some((item) => item.title === 'Stock transfer approval requested'));
    const pendingApprovals = await request('/approvals/pending', { token: tokens.manager });
    assert.equal(pendingApprovals.data.find((item) => item.id === happy.approval_id).description,
      'Transfer TR-000001: Chattogram Main Warehouse -> Dhaka Depot (1 item)');
    const happyDetail = await request(`/stock-transfers/${happy.id}`, { token: tokens.warehouse });
    assert.equal(happyDetail.status, 200);
    assert.equal(happyDetail.data.approval.id, happy.approval_id);
    assert.equal(happyDetail.data.approval.status, 'pending');
    assert.equal(happyDetail.data.items[0].sku, 'TMT-12');
    assert.equal(happyDetail.data.approval.history[0].action, 'submitted');
    const approved = await decide(tokens.manager, happy.approval_id, 'approved');
    assert.equal(approved.status, 200, JSON.stringify(approved.payload));
    assert.equal(await getStock(tokens.warehouse, chattogram.id, product12.id), '210.000');
    assert.equal(await getStock(tokens.warehouse, dhaka.id, product12.id), '115.000');
    const transferMovements = (await getMovements(tokens.warehouse, chattogram.id, product12.id))
      .filter((movement) => movement.reference_type === 'stock_transfer' && movement.reference_id === happy.id);
    assert.equal(transferMovements.length, 1);
    assert.equal(transferMovements[0].movement_type, 'transfer_out');
    assert.equal(transferMovements[0].quantity_change, '-30.000');
    assert.equal(transferMovements[0].balance_after, '210.000');
    const transferIn = await getMovements(tokens.warehouse, dhaka.id, product12.id);
    const transferInRow = transferIn.find((movement) => movement.reference_type === 'stock_transfer' && movement.reference_id === happy.id);
    assert.equal(transferInRow.movement_type, 'transfer_in');
    assert.equal(transferInRow.quantity_change, '30.000');
    assert.equal(transferInRow.balance_after, '115.000');
    const finalHappy = await request(`/stock-transfers/${happy.id}`, { token: tokens.manager });
    assert.equal(finalHappy.data.status, 'approved');
    assert.equal(finalHappy.data.approval.status, 'approved');
    assert.ok(finalHappy.data.approval.history.some((entry) => entry.action === 'approved'));
    const requesterNotifications = await request('/notifications', { token: tokens.warehouse });
    assert.ok(requesterNotifications.data.items.some((item) => item.title === 'Stock transfer approved'));

    const rejectedTransfer = await createTransfer(tokens.warehouse, chattogram.id, dhaka.id, [
      { product_id: product10.id, quantity: '2' },
    ]);
    const noComment = await decide(tokens.manager, rejectedTransfer.approval_id, 'rejected');
    assert.equal(noComment.status, 400);
    const rejectWithComment = await decide(tokens.manager, rejectedTransfer.approval_id, 'rejected', 'Not needed this week');
    assert.equal(rejectWithComment.status, 200);
    assert.equal(await getStock(tokens.warehouse, chattogram.id, product10.id), '180.000');
    const rejectedDetail = await request(`/stock-transfers/${rejectedTransfer.id}`, { token: tokens.manager });
    assert.equal(rejectedDetail.data.status, 'rejected');
    assert.equal(rejectedDetail.data.approval.comment, 'Not needed this week');
    const rejectedNotifications = await request('/notifications', { token: tokens.warehouse });
    assert.ok(rejectedNotifications.data.items.some((item) => item.title === 'Stock transfer rejected'));

    const shortageTransfer = await createTransfer(tokens.warehouse, chattogram.id, dhaka.id, [
      { product_id: product10.id, quantity: '150' },
    ]);
    const shortageCustomer = await createCustomer(tokens.sales, 'Integration Transfer Approval Shortage Customer', '5000000.00');
    const stockReducingOrder = await createOrder(tokens.sales, shortageCustomer.id, chattogram.id, product10.id, '50');
    const reducedStockSale = await confirm(tokens.sales, stockReducingOrder.id);
    assert.equal(reducedStockSale.status, 200, JSON.stringify(reducedStockSale.payload));
    const stockBeforeShortage = await getStock(tokens.warehouse, chattogram.id, product10.id);
    assert.equal(stockBeforeShortage, '130.000');
    const shortageDecision = await decide(tokens.manager, shortageTransfer.approval_id, 'approved');
    assert.equal(shortageDecision.status, 409);
    assert.deepEqual(shortageDecision.data.shortages, [{
      product_id: product10.id, product_name: 'TMT Bar 10mm', requested: '150.000', available: stockBeforeShortage,
    }]);
    assert.equal(await getStock(tokens.warehouse, chattogram.id, product10.id), stockBeforeShortage);
    const pendingAfterShortage = await request(`/stock-transfers/${shortageTransfer.id}`, { token: tokens.manager });
    assert.equal(pendingAfterShortage.data.status, 'pending');
    assert.equal(pendingAfterShortage.data.approval.status, 'pending');
    assert.equal(pendingAfterShortage.data.approval.comment, null);
    const noShortageMovements = (await getMovements(tokens.warehouse, chattogram.id, product10.id))
      .filter((movement) => movement.reference_type === 'stock_transfer' && movement.reference_id === shortageTransfer.id);
    const noDestinationShortageMovements = (await getMovements(tokens.warehouse, dhaka.id, product10.id))
      .filter((movement) => movement.reference_type === 'stock_transfer' && movement.reference_id === shortageTransfer.id);
    assert.equal(noShortageMovements.length + noDestinationShortageMovements.length, 0);

    const shortageReject = await decide(tokens.manager, shortageTransfer.approval_id, 'rejected', 'Stock is allocated to a sales order');
    assert.equal(shortageReject.status, 200, JSON.stringify(shortageReject.payload));
    assert.equal(shortageReject.data.status, 'rejected');
    assert.equal(shortageReject.data.comment, 'Stock is allocated to a sales order');
    const rejectedShortageDetail = await request(`/stock-transfers/${shortageTransfer.id}`, { token: tokens.manager });
    assert.equal(rejectedShortageDetail.data.status, 'rejected');
    assert.equal(rejectedShortageDetail.data.approval.status, 'rejected');
    const requesterNotificationsAfterShortage = await request('/notifications', { token: tokens.warehouse });
    assert.ok(requesterNotificationsAfterShortage.data.items.some((item) =>
      item.title === 'Stock transfer rejected' && item.body === 'Stock is allocated to a sales order'));
    const restoreSoldStock = await request(`/sales-orders/${stockReducingOrder.id}/cancel`, {
      token: tokens.sales, method: 'POST', body: {},
    });
    assert.equal(restoreSoldStock.status, 200, JSON.stringify(restoreSoldStock.payload));
    assert.equal(await getStock(tokens.warehouse, chattogram.id, product10.id), '180.000');

    for (const [body, status] of [
      [{ from_warehouse_id: chattogram.id, to_warehouse_id: chattogram.id, items: [{ product_id: product10.id, quantity: '1' }] }, 400],
      [{ from_warehouse_id: chattogram.id, to_warehouse_id: dhaka.id, items: [{ product_id: product10.id, quantity: '1' }, { product_id: product10.id, quantity: '2' }] }, 400],
      [{ from_warehouse_id: chattogram.id, to_warehouse_id: dhaka.id, items: [{ product_id: product10.id, quantity: '0' }] }, 400],
    ]) {
      const invalid = await request('/stock-transfers', { token: tokens.warehouse, method: 'POST', body });
      assert.equal(invalid.status, status, JSON.stringify(invalid.payload));
    }
    await pool.query('UPDATE products SET is_active = FALSE WHERE id = $1', [product10.id]);
    try {
      const inactiveProduct = await request('/stock-transfers', {
        token: tokens.warehouse, method: 'POST', body: {
          from_warehouse_id: chattogram.id, to_warehouse_id: dhaka.id,
          items: [{ product_id: product10.id, quantity: '1' }],
        },
      });
      assert.equal(inactiveProduct.status, 409);
    } finally {
      await pool.query('UPDATE products SET is_active = TRUE WHERE id = $1', [product10.id]);
    }
    await pool.query('UPDATE warehouses SET is_active = FALSE WHERE id = $1', [dhaka.id]);
    try {
      const inactiveWarehouse = await request('/stock-transfers', {
        token: tokens.warehouse, method: 'POST', body: {
          from_warehouse_id: chattogram.id, to_warehouse_id: dhaka.id,
          items: [{ product_id: product10.id, quantity: '1' }],
        },
      });
      assert.equal(inactiveWarehouse.status, 409);
    } finally {
      await pool.query('UPDATE warehouses SET is_active = TRUE WHERE id = $1', [dhaka.id]);
    }

    const secondWarehouseUser = await pool.query(
      `INSERT INTO users (full_name, email, password_hash, role, department_id)
       SELECT 'Integration Warehouse Officer 2', 'integration_warehouse2@factoryone.com', password_hash, 'warehouse_officer', department_id
       FROM users WHERE email = 'warehouse_officer@factoryone.com'
       RETURNING id`,
    );
    const warehouse2Login = await request('/auth/login', {
      method: 'POST', body: { email: 'integration_warehouse2@factoryone.com', password: integrationPassword },
    });
    assert.equal(warehouse2Login.status, 200);
    const warehouse2Token = warehouse2Login.data.token;
    const ownTransfer = await createTransfer(warehouse2Token, chattogram.id, dhaka.id, [
      { product_id: product10.id, quantity: '1' },
    ]);
    const otherOfficerList = await request('/stock-transfers', { token: tokens.warehouse });
    assert.equal(otherOfficerList.status, 200);
    assert.ok(!otherOfficerList.data.items.some((item) => item.id === ownTransfer.id));
    assert.equal((await request(`/stock-transfers/${ownTransfer.id}`, { token: tokens.warehouse })).status, 403);
    const warehouseOwnTransfer = await createTransfer(tokens.warehouse, chattogram.id, dhaka.id, [
      { product_id: product10.id, quantity: '1' },
    ]);
    const ownOfficerDecision = await decide(warehouse2Token, ownTransfer.approval_id, 'approved');
    assert.equal(ownOfficerDecision.status, 409);
    const ownWarehouseDecision = await decide(tokens.warehouse, warehouseOwnTransfer.approval_id, 'approved');
    assert.equal(ownWarehouseDecision.status, 409);
    const managerTransfers = await request('/stock-transfers?status=pending&limit=100', { token: tokens.manager });
    assert.ok(managerTransfers.data.items.some((item) => item.id === ownTransfer.id));
    assert.ok(managerTransfers.data.items.some((item) => item.id === warehouseOwnTransfer.id));
    assert.ok(secondWarehouseUser.rows[0].id);
    assert.equal((await request('/stock-transfers', { token: tokens.sales, method: 'POST', body: {} })).status, 403);
    assert.equal((await request('/stock-transfers', { token: tokens.employee, method: 'POST', body: {} })).status, 403);

    await pool.query("UPDATE users SET is_active = FALSE WHERE email = 'manager@factoryone.com'");
    try {
      const adminFallback = await createTransfer(tokens.warehouse, chattogram.id, dhaka.id, [
        { product_id: product10.id, quantity: '1' },
      ]);
      const fallbackDetail = await request(`/stock-transfers/${adminFallback.id}`, { token: tokens.admin });
      assert.equal(fallbackDetail.data.approver_name, 'Demo Admin');
      const fallbackCancel = await request(`/stock-transfers/${adminFallback.id}/cancel`, {
        token: tokens.warehouse, method: 'POST', body: {},
      });
      assert.equal(fallbackCancel.status, 200);
    } finally {
      await pool.query("UPDATE users SET is_active = TRUE WHERE email = 'manager@factoryone.com'");
    }

    const cancelled = await createTransfer(tokens.warehouse, chattogram.id, dhaka.id, [
      { product_id: product10.id, quantity: '1' },
    ]);
    const cancelResult = await request(`/stock-transfers/${cancelled.id}/cancel`, { token: tokens.warehouse, method: 'POST', body: {} });
    assert.equal(cancelResult.status, 200);
    assert.ok(cancelResult.data.decided_at);
    const cancelledApproval = await pool.query(
      "SELECT status FROM approval_requests WHERE type = 'stock_transfer' AND reference_id = $1", [cancelled.id],
    );
    assert.equal(cancelledApproval.rows[0].status, 'cancelled');
    const cancelledHistory = await pool.query(
      "SELECT action FROM approval_history WHERE approval_id = $1 AND action = 'cancelled'", [cancelled.approval_id],
    );
    assert.equal(cancelledHistory.rowCount, 1);
    const cancelledDecision = await decide(tokens.manager, cancelled.approval_id, 'approved');
    assert.equal(cancelledDecision.status, 409);
    const cancelDecided = await request(`/stock-transfers/${happy.id}/cancel`, { token: tokens.warehouse, method: 'POST', body: {} });
    assert.equal(cancelDecided.status, 409);

    const concurrencyProduct = product16.id;
    await pool.query('UPDATE warehouse_stock SET quantity = 100 WHERE warehouse_id = $1 AND product_id = $2', [chattogram.id, concurrencyProduct]);
    const destinationBeforeConcurrency = await getStock(tokens.warehouse, dhaka.id, concurrencyProduct);
    const transferA = await createTransfer(tokens.warehouse, chattogram.id, dhaka.id, [{ product_id: concurrencyProduct, quantity: '70' }]);
    const transferB = await createTransfer(tokens.warehouse, chattogram.id, dhaka.id, [{ product_id: concurrencyProduct, quantity: '70' }]);
    const concurrentApprovals = await Promise.all([
      decide(tokens.manager, transferA.approval_id, 'approved'),
      decide(tokens.manager, transferB.approval_id, 'approved'),
    ]);
    assert.deepEqual(concurrentApprovals.map((result) => result.status).sort(), [200, 409]);
    assert.equal(await getStock(tokens.warehouse, chattogram.id, concurrencyProduct), '30.000');
    assert.equal(destinationBeforeConcurrency, '110.000');
    assert.equal(await getStock(tokens.warehouse, dhaka.id, concurrencyProduct), '180.000');

    const doubleDecision = await createTransfer(tokens.warehouse, chattogram.id, dhaka.id, [{ product_id: product10.id, quantity: '5' }]);
    const beforeDouble = await getStock(tokens.warehouse, chattogram.id, product10.id);
    const doubleResults = await Promise.all([
      decide(tokens.manager, doubleDecision.approval_id, 'approved'),
      decide(tokens.manager, doubleDecision.approval_id, 'approved'),
    ]);
    assert.deepEqual(doubleResults.map((result) => result.status).sort(), [200, 409]);
    assert.equal(beforeDouble, '180.000');
    assert.equal(await getStock(tokens.warehouse, chattogram.id, product10.id), '175.000');
    const doubleLedger = (await getMovements(tokens.warehouse, chattogram.id, product10.id))
      .filter((movement) => movement.reference_type === 'stock_transfer' && movement.reference_id === doubleDecision.id);
    assert.equal(doubleLedger.length, 1);
    assert.equal(doubleLedger[0].movement_type, 'transfer_out');
    const doubleDestinationLedger = (await getMovements(tokens.warehouse, dhaka.id, product10.id))
      .filter((movement) => movement.reference_type === 'stock_transfer' && movement.reference_id === doubleDecision.id);
    assert.equal(doubleDestinationLedger.length, 1);
    assert.equal(doubleDestinationLedger[0].movement_type, 'transfer_in');
  });

  await t.test('stock adjustment rejects negative balance and writes adjustment ledger', async () => {
    const before = await getStock(tokens.warehouse, dhaka.id, product10.id);
    const rejected = await request('/stock/adjustments', {
      token: tokens.warehouse, method: 'POST',
      body: { warehouse_id: dhaka.id, product_id: product10.id, quantity_change: '-999.000', reason: 'Count correction' },
    });
    assert.equal(rejected.status, 409);
    assert.equal(await getStock(tokens.warehouse, dhaka.id, product10.id), before);

    const adjusted = await request('/stock/adjustments', {
      token: tokens.warehouse, method: 'POST',
      body: { warehouse_id: dhaka.id, product_id: product10.id, quantity_change: '1.125', reason: 'Cycle count correction' },
    });
    assert.equal(adjusted.status, 201, JSON.stringify(adjusted.payload));
    assert.equal(adjusted.data.balance, (Number(before) + 1.125).toFixed(3));
    assert.equal(adjusted.data.movement.movement_type, 'adjustment');
    assert.equal(adjusted.data.movement.reference_type, 'adjustment');
    assert.equal(adjusted.data.movement.note, 'Cycle count correction');
    const ledger = (await getMovements(tokens.warehouse, dhaka.id, product10.id))
      .filter((movement) => movement.id === String(adjusted.data.movement.id));
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].quantity_change, '1.125');
  });

  await t.test('admin is read-only for sales and stock writes while authorized roles can write', async () => {
    const tag = randomUUID();
    const customerBody = { name: `Role Permission Customer ${tag}`, credit_limit: '1000000.00' };
    const adminCustomerCreate = await request('/customers', {
      token: tokens.admin, method: 'POST', body: customerBody,
    });
    assert.equal(adminCustomerCreate.status, 403);
    const customer = await createCustomer(tokens.manager, customerBody.name, customerBody.credit_limit);

    const adminCustomerUpdate = await request(`/customers/${customer.id}`, {
      token: tokens.admin, method: 'PATCH', body: { phone: '+8801700000011' },
    });
    assert.equal(adminCustomerUpdate.status, 403);
    const customerUpdate = await request(`/customers/${customer.id}`, {
      token: tokens.manager, method: 'PATCH', body: { phone: '+8801700000011' },
    });
    assert.equal(customerUpdate.status, 200, JSON.stringify(customerUpdate.payload));

    const adminOrderCreate = await request('/sales-orders', {
      token: tokens.admin, method: 'POST',
      body: { customer_id: customer.id, warehouse_id: chattogram.id, items: [{ product_id: product10.id, quantity: '1' }] },
    });
    assert.equal(adminOrderCreate.status, 403);
    const paymentOrder = await createOrder(tokens.manager, customer.id, chattogram.id, product10.id, '1');
    const adminConfirm = await confirm(tokens.admin, paymentOrder.id);
    assert.equal(adminConfirm.status, 403);
    const confirmedPaymentOrder = await confirm(tokens.manager, paymentOrder.id);
    assert.equal(confirmedPaymentOrder.status, 200, JSON.stringify(confirmedPaymentOrder.payload));

    const adminPayment = await request(`/sales-orders/${paymentOrder.id}/payments`, {
      token: tokens.admin, method: 'POST', body: { amount: '1.00', method: 'cash' },
    });
    assert.equal(adminPayment.status, 403);
    const payment = await request(`/sales-orders/${paymentOrder.id}/payments`, {
      token: tokens.manager, method: 'POST', body: { amount: '1.00', method: 'cash' },
    });
    assert.equal(payment.status, 201, JSON.stringify(payment.payload));

    const receiptOrder = await createOrder(tokens.sales, customer.id, chattogram.id, product12.id, '1');
    const receiptOrderConfirmation = await confirm(tokens.sales, receiptOrder.id);
    assert.equal(receiptOrderConfirmation.status, 200, JSON.stringify(receiptOrderConfirmation.payload));
    const receiptBody = { amount: '1.00', method: 'cash' };
    const adminReceipt = await createReceipt(tokens.admin, customer.id, receiptBody);
    assert.equal(adminReceipt.status, 403);
    const receipt = await createReceipt(tokens.sales, customer.id, receiptBody);
    assert.equal(receipt.status, 201, JSON.stringify(receipt.payload));

    const draftToCancel = await createOrder(tokens.sales, customer.id, chattogram.id, product16.id, '1');
    const adminCancel = await request(`/sales-orders/${draftToCancel.id}/cancel`, {
      token: tokens.admin, method: 'POST', body: {},
    });
    assert.equal(adminCancel.status, 403);
    const cancelled = await request(`/sales-orders/${draftToCancel.id}/cancel`, {
      token: tokens.sales, method: 'POST', body: {},
    });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.payload));

    const stockBody = { warehouse_id: dhaka.id, product_id: product16.id, quantity: '0.001' };
    const adminStockIn = await request('/stock/in', { token: tokens.admin, method: 'POST', body: stockBody });
    assert.equal(adminStockIn.status, 403);
    const stockIn = await request('/stock/in', { token: tokens.warehouse, method: 'POST', body: stockBody });
    assert.equal(stockIn.status, 201, JSON.stringify(stockIn.payload));

    const adjustmentBody = {
      warehouse_id: dhaka.id, product_id: product16.id, quantity_change: '0.001', reason: 'Role permission check',
    };
    const adminAdjustment = await request('/stock/adjustments', {
      token: tokens.admin, method: 'POST', body: adjustmentBody,
    });
    assert.equal(adminAdjustment.status, 403);
    const adjustment = await request('/stock/adjustments', {
      token: tokens.warehouse, method: 'POST', body: adjustmentBody,
    });
    assert.equal(adjustment.status, 201, JSON.stringify(adjustment.payload));

    const transferBody = {
      from_warehouse_id: chattogram.id, to_warehouse_id: dhaka.id,
      items: [{ product_id: product16.id, quantity: '0.001' }],
    };
    const adminTransfer = await request('/stock-transfers', {
      token: tokens.admin, method: 'POST', body: transferBody,
    });
    assert.equal(adminTransfer.status, 403);
    const transfer = await request('/stock-transfers', {
      token: tokens.warehouse, method: 'POST', body: transferBody,
    });
    assert.equal(transfer.status, 201, JSON.stringify(transfer.payload));

    for (const route of ['/sales-orders?limit=1', '/payments?limit=1', '/customers?limit=1', '/products?limit=1',
      '/stock?limit=1', '/stock-transfers?limit=1']) {
      const read = await request(route, { token: tokens.admin });
      assert.equal(read.status, 200, `${route}: ${JSON.stringify(read.payload)}`);
    }
  });

  await t.test('real HTTP sales payment, dashboard, and warehouse adjustment smoke flow', async () => {
    const salesToken = await login('sales_officer@factoryone.com', 'sales_officer');
    const customer = await createCustomer(salesToken, 'Integration HTTP Smoke Customer', '0.00');
    const beforeDashboard = await request('/dashboard/summary', { token: salesToken });
    const order = await createOrder(salesToken, customer.id, chattogram.id, product12.id, '1');
    const confirmation = await request(`/sales-orders/${order.id}/confirm`, {
      token: salesToken, method: 'POST', body: { initial_payment: { amount: '95000.00', method: 'cash', reference: 'HTTP-SMOKE' } },
    });
    assert.equal(confirmation.status, 200, JSON.stringify(confirmation.payload));
    assert.equal(confirmation.data.paid_amount, '95000.00');
    assert.equal(confirmation.data.outstanding_amount, '0.00');

    const detail = await request(`/sales-orders/${order.id}`, { token: salesToken });
    assert.equal(detail.status, 200, JSON.stringify(detail.payload));
    assert.equal(detail.data.paid_amount, '95000.00');
    assert.equal(detail.data.outstanding_amount, '0.00');

    const afterDashboard = await request('/dashboard/summary', { token: salesToken });
    assert.equal(afterDashboard.status, 200, JSON.stringify(afterDashboard.payload));
    assert.equal(afterDashboard.data.sales.today_total, (Number(beforeDashboard.data.sales.today_total) + 95000).toFixed(2));
    assert.equal(afterDashboard.data.collections.today_total, (Number(beforeDashboard.data.collections.today_total) + 95000).toFixed(2));

    const warehouseToken = await login('warehouse_officer@factoryone.com', 'warehouse_officer');
    const adjustment = await request('/stock/adjustments', {
      token: warehouseToken, method: 'POST',
      body: { warehouse_id: dhaka.id, product_id: product10.id, quantity_change: '0.125', reason: 'HTTP smoke adjustment' },
    });
    assert.equal(adjustment.status, 201, JSON.stringify(adjustment.payload));
    const movements = await request(`/stock/movements?warehouse_id=${dhaka.id}&product_id=${product10.id}`, { token: warehouseToken });
    assert.equal(movements.status, 200, JSON.stringify(movements.payload));
    assert.ok(movements.data.items.some((movement) => movement.id === String(adjustment.data.movement.id)));
  });

  await t.test('registration, approval, rejection, account status, admin access, and audit lifecycle', async () => {
    const bcrypt = require('bcrypt');
    const tag = randomUUID();
    const password = 'Lifecycle-test-password-42';
    const email = `lifecycle-${tag}@example.com`;
    const adminId = (await pool.query(
      "SELECT id FROM users WHERE email = 'admin@factoryone.com'",
    )).rows[0].id;
    const otherAdminEmail = `lifecycle-admin-${tag}@example.com`;
    const otherAdmin = await pool.query(
      `INSERT INTO users (full_name, email, password_hash, role)
       VALUES ('Lifecycle Second Admin', $1, $2, 'admin') RETURNING id`,
      [otherAdminEmail, await bcrypt.hash(password, 4)],
    );
    const managerId = (await pool.query(
      "SELECT id FROM users WHERE email = 'manager@factoryone.com' AND status = 'active'",
    )).rows[0].id;
    const registrationBody = {
      name: 'Lifecycle Pending User',
      email,
      password,
      phone: '+8801700009911',
      note: 'Integration lifecycle request',
    };
    const register = (body, ip) => request('/auth/register', {
      method: 'POST',
      body,
      headers: { 'x-forwarded-for': ip },
    });

    const registration = await register(registrationBody, '203.0.113.31');
    assert.equal(registration.status, 202, JSON.stringify(registration.payload));
    assert.equal(registration.data.message, 'Request received. An admin will review it.');
    const pending = (await pool.query(
      'SELECT id, role, status, employee_id, signup_note, password_hash FROM users WHERE email = $1',
      [email],
    )).rows[0];
    assert.equal(pending.role, 'employee');
    assert.equal(pending.status, 'pending');
    assert.equal(pending.employee_id, null);
    assert.equal(pending.signup_note, registrationBody.note);
    assert.notEqual(pending.password_hash, password);
    const activeAdminIds = (await pool.query(
      "SELECT id FROM users WHERE role = 'admin' AND status = 'active' AND is_active = TRUE ORDER BY id",
    )).rows.map(({ id }) => id);
    const registrationNotifications = (await pool.query(
      `SELECT user_id FROM notifications
       WHERE title = 'New sign-up request' AND body = $1 ORDER BY user_id`,
      [`${registrationBody.name} has requested an account.`],
    )).rows.map(({ user_id }) => user_id);
    assert.deepEqual(registrationNotifications, activeAdminIds);

    const duplicate = await register(registrationBody, '203.0.113.31');
    assert.equal(duplicate.status, 202);
    assert.deepEqual(duplicate.payload, registration.payload);
    assert.equal((await pool.query('SELECT COUNT(*)::int AS count FROM users WHERE email = $1', [email])).rows[0].count, 1);
    assert.equal((await pool.query(
      `SELECT COUNT(*)::int AS count FROM notifications
       WHERE title = 'New sign-up request' AND body = $1`,
      [`${registrationBody.name} has requested an account.`],
    )).rows[0].count, activeAdminIds.length);
    assert.equal((await pool.query(
      "SELECT COUNT(*)::int AS count FROM audit_logs WHERE action = 'user.register' AND entity_id::text = $1",
      [String(pending.id)],
    )).rows[0].count, 1);

    const unknownFieldsEmail = `lifecycle-unknown-${tag}@example.com`;
    const unknownFields = await register({
      ...registrationBody,
      email: unknownFieldsEmail,
      role: 'admin',
      status: 'active',
    }, '203.0.113.32');
    assert.equal(unknownFields.status, 400);
    assert.equal((await pool.query('SELECT COUNT(*)::int AS count FROM users WHERE email = $1', [unknownFieldsEmail])).rows[0].count, 0);

    const limitIp = '198.51.100.230';
    const limitedResponses = [];
    for (let index = 0; index < 6; index += 1) {
      limitedResponses.push(await register({
        name: `Rate Limited ${index}`,
        email: `lifecycle-rate-${tag}-${index}@example.com`,
        password,
      }, limitIp));
    }
    assert.deepEqual(limitedResponses.map(({ status }) => status), [202, 202, 202, 202, 202, 429]);
    assert.equal(limitedResponses[5].payload.success, false);

    const pendingList = await request(`/admin/users?status=pending&search=${encodeURIComponent(email)}`, { token: tokens.admin });
    assert.equal(pendingList.status, 200, JSON.stringify(pendingList.payload));
    assert.equal(pendingList.data.items.length, 1);
    assert.equal(pendingList.data.items[0].email, email);
    assert.equal(Object.hasOwn(pendingList.data.items[0], 'password_hash'), false);
    const pendingDetail = await request(`/admin/users/${pending.id}`, { token: tokens.admin });
    assert.equal(pendingDetail.status, 200);
    assert.equal(pendingDetail.data.status, 'pending');

    const wrongPendingPassword = await request('/auth/login', {
      method: 'POST',
      body: { identifier: email, password: 'wrong-password' },
      headers: { 'x-forwarded-for': '203.0.113.33' },
    });
    assert.equal(wrongPendingPassword.status, 401);
    assert.equal(wrongPendingPassword.payload.message, 'Invalid email or password');
    assert.equal(wrongPendingPassword.payload.code, undefined);
    const pendingLogin = await request('/auth/login', {
      method: 'POST',
      body: { identifier: email, password },
      headers: { 'x-forwarded-for': '203.0.113.34' },
    });
    assert.equal(pendingLogin.status, 403);
    assert.equal(pendingLogin.payload.code, 'ACCOUNT_PENDING');

    const approved = await request(`/admin/users/${pending.id}/approve`, {
      token: tokens.admin,
      method: 'POST',
      body: { role: 'sales_officer', manager_id: managerId },
    });
    assert.equal(approved.status, 200, JSON.stringify(approved.payload));
    assert.equal(approved.data.role, 'sales_officer');
    assert.equal(approved.data.status, 'active');
    assert.match(approved.data.employee_id, /^EMP-[0-9]{4,}$/);
    const approvedRow = (await pool.query(
      'SELECT role, status, employee_id, manager_id, approved_by, approved_at FROM users WHERE id = $1',
      [pending.id],
    )).rows[0];
    assert.equal(approvedRow.role, 'sales_officer');
    assert.equal(approvedRow.status, 'active');
    assert.equal(approvedRow.manager_id, managerId);
    assert.equal(approvedRow.approved_by, adminId);
    assert.ok(approvedRow.approved_at);
    assert.equal((await pool.query(
      "SELECT COUNT(*)::int AS count FROM notifications WHERE user_id = $1 AND title = 'Sign-up request approved'",
      [pending.id],
    )).rows[0].count, 1);

    const successfulLogin = await request('/auth/login', {
      method: 'POST',
      body: { identifier: email, password },
      headers: { 'x-forwarded-for': '203.0.113.35' },
    });
    assert.equal(successfulLogin.status, 200, JSON.stringify(successfulLogin.payload));
    const activeToken = successfulLogin.data.token;
    assert.equal((await request('/auth/me', { token: activeToken })).status, 200);

    const nonAdminRoutes = [
      ['/admin/users', 'GET'],
      [`/admin/users/${pending.id}`, 'GET'],
      [`/admin/users/${pending.id}/approve`, 'POST'],
      [`/admin/users/${pending.id}/reject`, 'POST'],
      [`/admin/users/${pending.id}`, 'PATCH'],
      ['/admin/audit-logs', 'GET'],
    ];
    for (const [route, method] of nonAdminRoutes) {
      const forbidden = await request(route, {
        token: tokens.sales,
        method,
        ...(method === 'POST' ? { body: { role: 'employee', reason: 'Not allowed' } } : {}),
        ...(method === 'PATCH' ? { body: { status: 'disabled' } } : {}),
      });
      assert.equal(forbidden.status, 403, `${method} ${route}: ${JSON.stringify(forbidden.payload)}`);
    }

    const repeatApproval = await request(`/admin/users/${pending.id}/approve`, {
      token: tokens.admin,
      method: 'POST',
      body: { role: 'sales_officer' },
    });
    assert.equal(repeatApproval.status, 409);

    const rejectedEmail = `lifecycle-rejected-${tag}@example.com`;
    const rejectedRegistration = await register({
      name: 'Lifecycle Rejected User',
      email: rejectedEmail,
      password,
    }, '203.0.113.36');
    assert.equal(rejectedRegistration.status, 202);
    const rejectedUser = (await pool.query(
      'SELECT id FROM users WHERE email = $1',
      [rejectedEmail],
    )).rows[0];
    const disallowedAdminApproval = await request(`/admin/users/${rejectedUser.id}/approve`, {
      token: tokens.admin,
      method: 'POST',
      body: { role: 'admin' },
    });
    assert.equal(disallowedAdminApproval.status, 400);
    const rejection = await request(`/admin/users/${rejectedUser.id}/reject`, {
      token: tokens.admin,
      method: 'POST',
      body: { reason: 'Not eligible for this account role' },
    });
    assert.equal(rejection.status, 200, JSON.stringify(rejection.payload));
    assert.equal(rejection.data.status, 'rejected');
    assert.equal(rejection.data.employee_id, null);
    const rejectedLogin = await request('/auth/login', {
      method: 'POST',
      body: { identifier: rejectedEmail, password },
      headers: { 'x-forwarded-for': '203.0.113.37' },
    });
    assert.equal(rejectedLogin.status, 403);
    assert.equal(rejectedLogin.payload.code, 'ACCOUNT_REJECTED');
    const duplicateRejected = await register({
      name: 'Lifecycle Rejected User',
      email: rejectedEmail,
      password: 'a-different-password',
    }, '203.0.113.38');
    assert.equal(duplicateRejected.status, 202);
    assert.equal((await pool.query('SELECT COUNT(*)::int AS count FROM users WHERE email = $1', [rejectedEmail])).rows[0].count, 1);

    const disabled = await request(`/admin/users/${pending.id}`, {
      token: tokens.admin,
      method: 'PATCH',
      body: { status: 'disabled' },
    });
    assert.equal(disabled.status, 200, JSON.stringify(disabled.payload));
    assert.equal(disabled.data.status, 'disabled');
    assert.equal((await request('/auth/me', { token: activeToken })).status, 401);
    const disabledLogin = await request('/auth/login', {
      method: 'POST',
      body: { identifier: email, password },
      headers: { 'x-forwarded-for': '203.0.113.39' },
    });
    assert.equal(disabledLogin.status, 403);
    assert.equal(disabledLogin.payload.code, 'ACCOUNT_DISABLED');
    const enabled = await request(`/admin/users/${pending.id}`, {
      token: tokens.admin,
      method: 'PATCH',
      body: { status: 'active' },
    });
    assert.equal(enabled.status, 200);
    assert.equal(enabled.data.status, 'active');
    const reenabledLogin = await request('/auth/login', {
      method: 'POST',
      body: { identifier: email, password },
      headers: { 'x-forwarded-for': '203.0.113.40' },
    });
    assert.equal(reenabledLogin.status, 200, JSON.stringify(reenabledLogin.payload));
    assert.equal((await request('/auth/me', { token: reenabledLogin.data.token })).status, 200);

    for (const [userId, body] of [
      [adminId, { status: 'disabled' }],
      [adminId, { role: 'manager' }],
      [otherAdmin.rows[0].id, { status: 'disabled' }],
      [otherAdmin.rows[0].id, { role: 'manager' }],
    ]) {
      const protectedAdmin = await request(`/admin/users/${userId}`, {
        token: tokens.admin,
        method: 'PATCH',
        body,
      });
      assert.equal(protectedAdmin.status, 409, JSON.stringify(protectedAdmin.payload));
    }

    const auditList = await request(`/admin/audit-logs?action=user.approve&actor_id=${adminId}&limit=100`, {
      token: tokens.admin,
    });
    assert.equal(auditList.status, 200, JSON.stringify(auditList.payload));
    const approvalAudit = auditList.data.items.find((item) => item.entity_id === String(pending.id));
    assert.ok(approvalAudit);
    assert.equal(approvalAudit.actor_name, 'Demo Admin');
    assert.ok(approvalAudit.actor_employee_id);

    const lifecycleIds = [String(pending.id), String(rejectedUser.id)];
    const auditRows = await pool.query(
      `SELECT action, metadata::text AS metadata FROM audit_logs
       WHERE entity_type IN ('user', 'auth') AND entity_id::text = ANY($1::text[])`,
      [lifecycleIds],
    );
    const auditActions = new Set(auditRows.rows.map(({ action }) => action));
    for (const action of ['user.register', 'user.approve', 'user.reject', 'user.disable', 'user.enable', 'auth.login', 'auth.login_failed']) {
      assert.ok(auditActions.has(action), `missing audit action ${action}`);
    }
    for (const row of auditRows.rows.filter(({ action }) => action === 'auth.login_failed')) {
      assert.deepEqual(Object.keys(JSON.parse(row.metadata)), ['identifier']);
    }
    const hashes = (await pool.query(
      'SELECT password_hash FROM users WHERE id = ANY($1::int[])',
      [[pending.id, rejectedUser.id]],
    )).rows.map(({ password_hash }) => password_hash);
    const serializedAudit = JSON.stringify(auditRows.rows);
    assert.equal(serializedAudit.includes(password), false);
    assert.ok(hashes.every((hash) => !serializedAudit.includes(hash)));
  });

  await t.test('lifecycle migration is idempotent and preserves existing employee IDs', async () => {
    const before = await pool.query('SELECT id, employee_id, status FROM users ORDER BY id');
    const migrationPath = path.join(__dirname, '..', '..', 'src', 'db', 'migrations', '010_user_lifecycle.sql');
    const migrationSql = await fs.readFile(migrationPath, 'utf8');
    const client = await pool.connect();
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await client.query('BEGIN');
        await client.query(migrationSql);
        await client.query('COMMIT');
      }
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    const after = await pool.query('SELECT id, employee_id, status FROM users ORDER BY id');
    assert.deepEqual(after.rows, before.rows);
  });

  await t.test('employee ID status constraint allows null only for pending or rejected accounts', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('ALTER TABLE users DISABLE TRIGGER users_assign_employee_id');
      for (const status of ['active', 'disabled']) {
        await client.query('SAVEPOINT invalid_employee_id');
        let constraintError;
        try {
          await client.query(
            `INSERT INTO users (full_name, email, password_hash, role, status, employee_id)
             VALUES ('Invalid employee ID', $1, 'not-a-real-password-hash', 'employee', $2, NULL)`,
            [`lifecycle-null-${status}-${randomUUID()}@example.com`, status],
          );
        } catch (error) {
          constraintError = error;
        }
        assert.equal(constraintError?.code, '23514');
        assert.equal(constraintError?.constraint, 'users_employee_id_status_check');
        await client.query('ROLLBACK TO SAVEPOINT invalid_employee_id');
      }
      await client.query('ROLLBACK');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });
});
