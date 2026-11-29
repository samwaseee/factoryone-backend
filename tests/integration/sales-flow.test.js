const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
require('dotenv').config();

const testDatabaseUrl = process.env.DATABASE_URL_TEST;
const configuredDatabaseUrl = process.env.DATABASE_URL;
let skipReason;
if (!testDatabaseUrl) {
  skipReason = 'DATABASE_URL_TEST is missing; integration tests require an explicitly configured test database.';
} else if (configuredDatabaseUrl && configuredDatabaseUrl === testDatabaseUrl) {
  skipReason = 'DATABASE_URL_TEST matches DATABASE_URL; refusing to seed the configured non-test database.';
}

function runSeed() {
  const seedPath = path.join(__dirname, '..', '..', 'src', 'db', 'seed.js');
  const result = spawnSync(process.execPath, [seedPath], {
    cwd: path.join(__dirname, '..', '..'),
    encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: testDatabaseUrl },
    timeout: 120_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Test database seed failed (exit ${result.status}).\n${result.stdout}\n${result.stderr}`);
  }
}

function runMigrations() {
  const migrationPath = path.join(__dirname, '..', '..', 'src', 'db', 'migrate.js');
  const result = spawnSync(process.execPath, [migrationPath], {
    cwd: path.join(__dirname, '..', '..'),
    encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: testDatabaseUrl },
    timeout: 120_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Test database migrations failed (exit ${result.status}).\n${result.stdout}\n${result.stderr}`);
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
  process.env.ENABLE_DEMO_ACCOUNTS = 'true';
  runMigrations();
  runSeed();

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
  async function request(route, { token, method = 'GET', body } = {}) {
    const response = await fetch(`${baseUrl}${route}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const payload = await response.json();
    return { status: response.status, payload, data: payload.data };
  }
  async function login(email, role) {
    const result = await request('/auth/login', {
      method: 'POST', body: { email, password: 'Demo@123' },
    });
    assert.equal(result.status, 200, `login for ${role}: ${JSON.stringify(result.payload)}`);
    assert.equal(result.data.user.role, role);
    return result.data.token;
  }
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
  async function confirm(token, orderId) {
    return request(`/sales-orders/${orderId}/confirm`, { token, method: 'POST', body: {} });
  }

  const tokens = {
    sales: await login('sales_officer@factoryone.com', 'sales_officer'),
    warehouse: await login('warehouse_officer@factoryone.com', 'warehouse_officer'),
    manager: await login('manager@factoryone.com', 'manager'),
    admin: await login('admin@factoryone.com', 'admin'),
    employee: await login('employee@factoryone.com', 'employee'),
  };

  await t.test('documentation endpoint and focused demo accounts are available', async () => {
    const openapiResponse = await fetch(`${new URL(baseUrl).origin}/api-docs.json`);
    const openapi = await openapiResponse.json();
    assert.equal(openapiResponse.status, 200);
    assert.equal(openapi.openapi, '3.0.0');
    assert.ok(openapi.paths['/api/v1/sales-orders']);
    assert.ok(openapi.paths['/api/v1/stock/availability']);
    assert.ok(openapi.paths['/api/v1/stock-transfers']);
    assert.ok(openapi.paths['/api/v1/stock-transfers/{id}/cancel']);
    const accounts = await request('/auth/demo-accounts');
    assert.equal(accounts.status, 200);
    assert.deepEqual(accounts.data.map((account) => account.role).sort(), ['admin', 'manager', 'sales_officer', 'warehouse_officer']);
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
      { product_id: product10.id, quantity: '500' },
    ]);
    const stockBeforeShortage = await getStock(tokens.warehouse, chattogram.id, product10.id);
    const shortageDecision = await decide(tokens.manager, shortageTransfer.approval_id, 'approved');
    assert.equal(shortageDecision.status, 409);
    assert.deepEqual(shortageDecision.data.shortages, [{
      product_id: product10.id, product_name: 'TMT Bar 10mm', requested: '500.000', available: stockBeforeShortage,
    }]);
    assert.equal(await getStock(tokens.warehouse, chattogram.id, product10.id), stockBeforeShortage);
    const pendingAfterShortage = await request(`/stock-transfers/${shortageTransfer.id}`, { token: tokens.manager });
    assert.equal(pendingAfterShortage.data.approval.status, 'pending');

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
      method: 'POST', body: { email: 'integration_warehouse2@factoryone.com', password: 'Demo@123' },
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
    const adminOwnTransfer = await createTransfer(tokens.admin, chattogram.id, dhaka.id, [
      { product_id: product10.id, quantity: '1' },
    ]);
    const ownOfficerDecision = await decide(warehouse2Token, ownTransfer.approval_id, 'approved');
    assert.equal(ownOfficerDecision.status, 409);
    const ownAdminDecision = await decide(tokens.admin, adminOwnTransfer.approval_id, 'approved');
    assert.equal(ownAdminDecision.status, 409);
    const managerTransfers = await request('/stock-transfers?status=pending&limit=100', { token: tokens.manager });
    assert.ok(managerTransfers.data.items.some((item) => item.id === ownTransfer.id));
    assert.ok(managerTransfers.data.items.some((item) => item.id === adminOwnTransfer.id));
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
});
