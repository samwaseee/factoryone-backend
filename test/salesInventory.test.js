const test = require('node:test');
const assert = require('node:assert/strict');
const { z } = require('zod');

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
