const test = require('node:test');
const assert = require('node:assert/strict');
const { z } = require('zod');
const jwt = require('jsonwebtoken');

const calls = [];
let handler;
const client = {
  async query(sql, params = []) {
    const normalized = sql.replace(/\s+/g, ' ').trim();
    calls.push({ sql: normalized, params });
    return handler(normalized, params);
  },
  release() {},
};
const mockPool = {
  async connect() { return client; },
  async query(sql, params = []) { return client.query(sql, params); },
};
const poolPath = require.resolve('../src/db/pool');
require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: { pool: mockPool } };
const salesOrderService = require('../src/services/salesOrder.service');
const paymentService = require('../src/services/payment.service');
const errorHandler = require('../src/middleware/errorHandler');
const validate = require('../src/utils/validate');
const authenticate = require('../src/middleware/authenticate');
const healthController = require('../src/controllers/health.controller');
const { paginationSchema, parsePagination } = require('../src/utils/pagination');

test('admin overview audit summaries expose only approved user metadata and redact auth details', () => {
  const { formatAuditSummary } = require('../src/services/adminUsers.service');
  assert.equal(
    formatAuditSummary('user.update_role', {
      role: 'manager',
      employee_id: 'EMP-0012',
      reason: 'Approved by HR',
      identifier: 'private@example.test',
      password: 'never expose',
    }),
    'role: manager; employee_id: EMP-0012; reason: Approved by HR',
  );
  assert.equal(
    formatAuditSummary('user.register', { email: 'private@example.test', password: 'never expose' }),
    null,
  );
  assert.equal(
    formatAuditSummary('auth.login_failed', { identifier: 'private@example.test' }),
    null,
  );
});

test('login accepts employee IDs and email identifiers while preserving identical failures', async () => {
  const bcrypt = require('bcrypt');
  const { login } = require('../src/services/auth.service');
  const passwordHash = await bcrypt.hash('valid-password', 4);
  const account = {
    id: 12, full_name: 'Test Employee', email: 'worker@example.com', employee_id: 'EMP-0012',
    password_hash: passwordHash, role: 'employee', is_active: true, status: 'active',
    phone: null, designation: null, department_id: null, manager_id: null,
  };
  const previousSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'unit-test-jwt-secret';
  setHandler((sql, [identifier]) => {
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return { rows: [], rowCount: 0 };
    if (sql.startsWith('INSERT INTO audit_logs')) return { rows: [], rowCount: 1 };
    assert.match(sql, /LOWER\(u\.employee_id\)/);
    const found = [account.email, account.employee_id, 'EMP-INACTIVE'].some((value) => value.toLowerCase() === identifier.toLowerCase());
    return { rows: found ? [{ ...account, is_active: identifier === 'EMP-INACTIVE' ? false : account.is_active }] : [], rowCount: found ? 1 : 0 };
  });
  try {
    for (const identifier of ['EMP-0012', 'emp-0012', 'WORKER@example.com']) {
      const result = await login(identifier, 'valid-password');
      assert.equal(result.user.employee_id, 'EMP-0012');
      assert.ok(result.token);
    }
    const failures = await Promise.all([
      login('EMP-0012', 'wrong-password'),
      login('EMP-9999', 'valid-password'),
      login('unknown@example.com', 'valid-password'),
      login('EMP-INACTIVE', 'valid-password'),
    ].map((promise) => promise.then(() => null, (error) => error)));
    assert.ok(failures.every((error) => error?.status === 401));
    assert.equal(new Set(failures.map((error) => error.message)).size, 1);
    const auditRows = calls.filter(({ sql }) => sql.startsWith('INSERT INTO audit_logs'));
    assert.equal(auditRows.length, 7);
    assert.ok(auditRows.every(({ params }) => Object.keys(JSON.parse(params[6])).join() === 'identifier'));
    assert.equal(JSON.stringify(auditRows).includes('valid-password'), false);
  } finally {
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
  }
});

test('lifecycle login codes are returned only after password verification', async () => {
  const bcrypt = require('bcrypt');
  const { login } = require('../src/services/auth.service');
  const password = 'correct-password';
  const account = {
    id: 13,
    full_name: 'Pending Employee',
    email: 'pending@example.com',
    employee_id: null,
    password_hash: await bcrypt.hash(password, 4),
    role: 'employee',
    is_active: true,
    phone: null,
    designation: null,
    department_id: null,
    manager_id: null,
  };
  const statuses = [
    ['pending', 'ACCOUNT_PENDING'],
    ['rejected', 'ACCOUNT_REJECTED'],
    ['disabled', 'ACCOUNT_DISABLED'],
  ];
  setHandler((sql) => {
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return { rows: [], rowCount: 0 };
    if (sql.startsWith('INSERT INTO audit_logs')) return { rows: [], rowCount: 1 };
    if (sql.startsWith('SELECT')) {
      const status = statuses.find(([value]) => value === account.status)?.[0];
      return { rows: [{ ...account, status }], rowCount: 1 };
    }
    throw new Error(`Unexpected query: ${sql}`);
  });

  for (const [status, code] of statuses) {
    account.status = status;
    await assert.rejects(login(account.email, 'wrong-password'), (error) => {
      assert.equal(error.status, 401);
      assert.equal(error.message, 'Invalid email or password');
      assert.equal(error.apiCode, undefined);
      return true;
    });
    await assert.rejects(login(account.email, password), (error) => {
      assert.equal(error.status, 403);
      assert.equal(error.apiCode, code);
      return true;
    });
  }
  const auditRows = calls.filter(({ sql }) => sql.startsWith('INSERT INTO audit_logs'));
  assert.equal(auditRows.length, 6);
  assert.ok(auditRows.every(({ params }) => Object.keys(JSON.parse(params[6])).join() === 'identifier'));
  assert.equal(JSON.stringify(auditRows).includes(password), false);
  assert.equal(JSON.stringify(auditRows).includes(account.password_hash), false);
});

function setHandler(fn) {
  calls.length = 0;
  handler = fn;
}

test('validator replaces default regex messages and preserves custom regex messages', () => {
  function validationError(schema) {
    let error;
    validate(schema)({ body: { code: 'bad value' } }, {}, (nextError) => { error = nextError; });
    return error;
  }

  const defaultRegex = validationError(z.object({ code: z.string().regex(/^[A-Z]+$/) }));
  assert.equal(defaultRegex.status, 400);
  assert.deepEqual(defaultRegex.details.errors, [{ field: 'code', message: 'Invalid format' }]);

  const customRegex = validationError(z.object({ code: z.string().regex(/^[A-Z]+$/, 'Code must use uppercase letters') }));
  assert.equal(customRegex.details.errors[0].message, 'Code must use uppercase letters');
});

test('PostgreSQL client constraint errors map to sanitized HTTP errors', () => {
  for (const [code, constraint, expectedStatus, expectedMessage] of [
    ['23505', 'some_unique_key', 409, 'Duplicate value'],
    ['23505', 'products_sku_key', 409, 'A product with this SKU already exists'],
    ['23503', undefined, 409, 'Related record does not exist'],
    ['23514', undefined, 400, 'Value violates a data constraint'],
  ]) {
    let response;
    const res = {
      headersSent: false,
      status(status) { response = { status }; return this; },
      json(body) { response.body = body; return this; },
    };
    errorHandler({ code, constraint, detail: 'sensitive SQL detail', message: 'raw database message' }, {}, res, () => {});
    assert.equal(response.status, expectedStatus);
    assert.equal(response.body.message, expectedMessage);
    assert.equal(JSON.stringify(response.body).includes('sensitive SQL detail'), false);
    assert.equal(JSON.stringify(response.body).includes('raw database message'), false);
  }
});

test('API error codes are included in the standard error envelope', () => {
  let response;
  const res = {
    headersSent: false,
    status(status) { response = { status }; return this; },
    json(body) { response.body = body; return this; },
  };
  errorHandler({ status: 403, apiCode: 'ACCOUNT_PENDING', message: 'Account is awaiting admin approval' }, {}, res, () => {});
  assert.deepEqual(response, {
    status: 403,
    body: {
      success: false,
      data: null,
      message: 'Account is awaiting admin approval',
      code: 'ACCOUNT_PENDING',
    },
  });
});

test('health endpoint returns liveness without querying the database', () => {
  calls.length = 0;
  let response;
  healthController.getHealth({}, {
    status(status) { this.statusCode = status; return this; },
    json(body) { response = { status: this.statusCode, body }; return this; },
  });
  assert.deepEqual(response, { status: 200, body: { success: true, data: { status: 'ok' } } });
  assert.equal(calls.length, 0);
});

test('API documentation routes are disabled unless explicitly enabled', async (t) => {
  const appPath = require.resolve('../src/app');
  const previousApp = require.cache[appPath];
  const routeCache = new Map(Object.entries(require.cache).filter(([filename]) => filename.replaceAll('\\', '/').includes('/src/routes/')));
  const previousFlag = process.env.ENABLE_API_DOCS;
  delete process.env.ENABLE_API_DOCS;
  delete require.cache[appPath];
  const app = require('../src/app');
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    if (previousFlag === undefined) delete process.env.ENABLE_API_DOCS;
    else process.env.ENABLE_API_DOCS = previousFlag;
    for (const filename of Object.keys(require.cache)) {
      if (filename.replaceAll('\\', '/').includes('/src/routes/')) delete require.cache[filename];
    }
    for (const [filename, module] of routeCache) require.cache[filename] = module;
    delete require.cache[appPath];
    if (previousApp) require.cache[appPath] = previousApp;
  });
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(`${base}/api-docs`)).status, 404);
  assert.equal((await fetch(`${base}/api-docs.json`)).status, 404);
});

test('login route enforces its configured rate limit', async () => {
  const authRoutesPath = require.resolve('../src/routes/auth.routes');
  const previousAuthRoutes = require.cache[authRoutesPath];
  const previousLimit = process.env.LOGIN_RATE_LIMIT_MAX;
  process.env.LOGIN_RATE_LIMIT_MAX = '2';
  delete require.cache[authRoutesPath];

  let server;
  try {
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use(require('../src/routes/auth.routes'));
    app.use(errorHandler);
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.once('listening', resolve);
    });

    const base = `http://127.0.0.1:${server.address().port}/login`;
    const statuses = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const response = await fetch(base, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      statuses.push(response.status);
    }
    assert.deepEqual(statuses, [400, 400, 429]);
  } finally {
    if (server?.listening) {
      await new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeIdleConnections?.();
      });
    }
    if (previousLimit === undefined) delete process.env.LOGIN_RATE_LIMIT_MAX;
    else process.env.LOGIN_RATE_LIMIT_MAX = previousLimit;
    delete require.cache[authRoutesPath];
    if (previousAuthRoutes) require.cache[authRoutesPath] = previousAuthRoutes;
  }
});

test('authentication rejects non-HS256 and unsigned JWTs with 401', async () => {
  const originalSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'unit-test-jwt-secret';
  const tokens = [
    jwt.sign({ id: 1, role: 'admin' }, process.env.JWT_SECRET, { algorithm: 'HS384' }),
    jwt.sign({ id: 1, role: 'admin' }, null, { algorithm: 'none' }),
  ];
  try {
    for (const token of tokens) {
      calls.length = 0;
      const error = await new Promise((resolve) => {
        authenticate({ get: () => `Bearer ${token}` }, {}, resolve);
      });
      assert.equal(error.status, 401);
      assert.equal(calls.length, 0, 'rejected tokens must not trigger a database lookup');
    }
  } finally {
    if (originalSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalSecret;
  }
});

test('customer list clamps limit=1000 to 100 returned rows', async (t) => {
  const express = require('express');
  const authenticatePath = require.resolve('../src/middleware/authenticate');
  const authorizePath = require.resolve('../src/middleware/authorize');
  const previousAuthenticate = require.cache[authenticatePath];
  const previousAuthorize = require.cache[authorizePath];
  require.cache[authenticatePath] = {
    id: authenticatePath, filename: authenticatePath, loaded: true,
    exports: (req, res, next) => { req.user = { id: 1, role: 'sales_officer' }; next(); },
  };
  require.cache[authorizePath] = {
    id: authorizePath, filename: authorizePath, loaded: true,
    exports: () => (req, res, next) => next(),
  };

  try {
    const masterDataRoutes = require('../src/routes/masterData.routes');
    const app = express();
    app.use(masterDataRoutes);
    setHandler((sql, params) => {
      if (sql.startsWith('WITH order_payments AS')) {
        return { rows: Array.from({ length: params[4] }, (_, id) => ({ id: id + 1, outstanding: '0.00', my_outstanding: '0.00', available_credit: '0.00', _total: 1000 })), rowCount: params[4] };
      }
      throw new Error(`Unexpected query: ${sql}`);
    });

    const server = app.listen(0, '127.0.0.1');
    t.after(() => new Promise((resolve) => server.close(resolve)));
    await new Promise((resolve) => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/customers?limit=1000`);
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.data.items.length, 100);
    assert.equal(body.data.limit, 100);
    assert.equal(calls.find(({ sql }) => sql.startsWith('WITH order_payments AS')).params[4], 100);
    assert.equal(parsePagination(paginationSchema.parse({ limit: '1000' })).limit, 100);
  } finally {
    if (previousAuthenticate) require.cache[authenticatePath] = previousAuthenticate;
    else delete require.cache[authenticatePath];
    if (previousAuthorize) require.cache[authorizePath] = previousAuthorize;
    else delete require.cache[authorizePath];
  }
});

test('sales order totals are calculated by SQL from product prices', async () => {
  setHandler((sql, params) => {
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
    if (sql.startsWith('SELECT id FROM customers')) return { rows: [{ id: 3 }], rowCount: 1 };
    if (sql.startsWith('SELECT id FROM warehouses')) return { rows: [{ id: 2 }], rowCount: 1 };
    if (sql.startsWith('INSERT INTO sales_orders')) return { rows: [{ id: 9, order_no: 'SO-000009', status: 'draft' }], rowCount: 1 };
    if (sql.startsWith('INSERT INTO sales_order_items')) return { rows: [{ id: 1 }], rowCount: 1 };
    if (sql.startsWith('UPDATE sales_orders SET total_amount')) return { rows: [{ id: 9, total_amount: '437.50', status: 'draft' }], rowCount: 1 };
    throw new Error(`Unexpected query: ${sql} ${params}`);
  });
  const result = await salesOrderService.create({ customer_id: 3, warehouse_id: 2, items: [{ product_id: 7, quantity: '0.005' }] }, { id: 4 });
  assert.equal(result.total_amount, '437.50');
  assert.ok(calls.some(({ sql }) => sql.includes('ROUND($3::numeric * p.unit_price, 2)')));
  assert.ok(calls.some(({ sql }) => sql.includes('SUM(line_total)')));
});

test('confirmation returns 409 with products short on stock', async () => {
  setHandler((sql) => {
    if (sql === 'BEGIN' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
    if (sql.startsWith('SELECT * FROM sales_orders')) return { rows: [{ id: 5, customer_id: 3, warehouse_id: 2, created_by: 4, status: 'draft', total_amount: '200.00' }], rowCount: 1 };
    if (sql.startsWith('SELECT credit_limit FROM customers')) return { rows: [{ credit_limit: '1000.00' }], rowCount: 1 };
    if (sql.startsWith('WITH order_balances AS')) return { rows: [{ credit_limit: '1000.00', outstanding: '0.00', order_total: '200.00', exceeds: false }], rowCount: 1 };
    if (sql.startsWith('SELECT product_id, quantity FROM sales_order_items')) return { rows: [{ product_id: 7, quantity: '3.000' }], rowCount: 1 };
    if (sql.startsWith('SELECT product_id FROM warehouse_stock')) return { rows: [], rowCount: 0 };
    if (sql.startsWith('SELECT soi.product_id')) return { rows: [{ product_id: 7, product_name: 'TMT Bar 10mm', requested: '3.000', available: '1.250' }], rowCount: 1 };
    throw new Error(`Unexpected query: ${sql}`);
  });
  await assert.rejects(salesOrderService.confirm(5, { id: 4, role: 'sales_officer' }), (error) => {
    assert.equal(error.status, 409);
    assert.equal(error.details.shortages[0].available, '1.250');
    return true;
  });
});

test('payment rejects an amount above the SQL outstanding balance', async () => {
  setHandler((sql) => {
    if (sql === 'BEGIN' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
    if (sql.startsWith('SELECT * FROM sales_orders')) return { rows: [{ id: 5, created_by: 4, customer_id: 3, status: 'confirmed', total_amount: '100.00' }], rowCount: 1 };
    if (sql.startsWith('WITH paid AS')) return { rows: [{ valid: false, paid_amount: '80.00', outstanding_amount: '20.00' }], rowCount: 1 };
    throw new Error(`Unexpected query: ${sql}`);
  });
  await assert.rejects(paymentService.create(5, { amount: '20.01', method: 'cash' }, { id: 4, role: 'sales_officer' }), (error) => {
    assert.equal(error.status, 409);
    assert.equal(error.details.outstanding_amount, '20.00');
    return true;
  });
});

test('cancelling an unpaid confirmed order restores stock and writes sale_cancel movements', async () => {
  setHandler((sql) => {
    if (sql === 'BEGIN' || sql === 'COMMIT') return { rows: [], rowCount: 0 };
    if (sql.startsWith('SELECT * FROM sales_orders')) return { rows: [{ id: 5, order_no: 'SO-000005', customer_id: 3, warehouse_id: 2, created_by: 4, status: 'confirmed' }], rowCount: 1 };
    if (sql.startsWith('SELECT COALESCE(SUM(amount)')) return { rows: [{ paid: '0.00' }], rowCount: 1 };
    if (sql.startsWith('SELECT product_id, quantity FROM sales_order_items')) return { rows: [{ product_id: 7, quantity: '2.500' }], rowCount: 1 };
    if (sql.startsWith('SELECT product_id FROM warehouse_stock')) return { rows: [{ product_id: 7 }], rowCount: 1 };
    if (sql.startsWith('UPDATE warehouse_stock SET quantity = quantity +')) return { rows: [{ quantity: '12.500' }], rowCount: 1 };
    if (sql.startsWith('INSERT INTO stock_movements')) return { rows: [{ id: 20, movement_type: 'sale_cancel' }], rowCount: 1 };
    if (sql.startsWith("UPDATE sales_orders SET status = 'cancelled'")) return { rows: [{ id: 5, status: 'cancelled' }], rowCount: 1 };
    if (sql.startsWith('INSERT INTO audit_logs')) return { rows: [], rowCount: 1 };
    throw new Error(`Unexpected query: ${sql}`);
  });
  const result = await salesOrderService.cancel(5, { id: 4, role: 'sales_officer' });
  assert.equal(result.status, 'cancelled');
  assert.ok(calls.some(({ sql, params }) => sql.startsWith('UPDATE warehouse_stock SET quantity = quantity +') && params[2] === '2.500'));
  assert.ok(calls.some(({ sql, params }) => sql.startsWith('INSERT INTO stock_movements') && params.includes('2.500')));
});
