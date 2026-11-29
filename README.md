# FactoryOne Backend

FactoryOne is a Node.js and Express 5 API for factory sales, inventory, warehouse transfers, customer payments, and staff leave/approvals. It uses PostgreSQL, Zod request validation, and JWT bearer authentication. The API base path is `/api/v1`.

## Requirements and setup

- Node.js 20 or later
- PostgreSQL 14 or later

Install dependencies and create a local environment file:

```sh
npm install
cp .env.example .env
```

Set `DATABASE_URL` in `.env` to a PostgreSQL database you can modify. Set `JWT_SECRET` to a long, private random value. The other example values configure port `3000` and enable the demo accounts endpoint.

Apply migrations and load the development dataset:

```sh
npm run db:migrate
npm run db:seed
```

The seed command resets the application tables and inserts demo users, products, warehouses, stock balances, and customers. Use it only with a development database.

Start the API:

```sh
npm run dev
```

The API listens on `http://localhost:3000`. Swagger UI is at `/api-docs`; its OpenAPI JSON is at `/api-docs.json`.

### PostgreSQL SSL mode

The `pg-connection-string` warning about `sslmode=require` explains that the current driver treats `require` as `verify-full` (certificate and hostname verification). A future `pg-connection-string` v3 / `pg` v9 change will interpret these modes using libpq semantics, which have weaker security guarantees. To keep the current strict behavior, use `sslmode=verify-full`. To opt into the upcoming libpq-compatible behavior, use `uselibpqcompat=true&sslmode=require`.

For example, change only the connection string you supply to the process:

```text
postgresql://USER:PASSWORD@HOST/DATABASE?sslmode=verify-full
```

or:

```text
postgresql://USER:PASSWORD@HOST/DATABASE?uselibpqcompat=true&sslmode=require
```

## Demo accounts

`GET /api/v1/auth/demo-accounts` is disabled by default and returns `404`. Set `ENABLE_DEMO_ACCOUNTS=true` to enable the endpoint and list the seeded accounts. The seeded password is `Demo@123` for each account:

| Role | Email |
| --- | --- |
| Admin | `admin@factoryone.com` |
| Manager | `manager@factoryone.com` |
| Sales officer | `sales_officer@factoryone.com` |
| Warehouse officer | `warehouse_officer@factoryone.com` |
| Employee | `employee@factoryone.com` |
| HR officer | `hr_officer@factoryone.com` |
| Transporter | `transporter@factoryone.com` |

Log in at `POST /api/v1/auth/login` with `{"email":"sales_officer@factoryone.com","password":"Demo@123"}`. Use the returned `data.token` as `Authorization: Bearer <token>` on authenticated routes.

## Sales and payments flow

1. A sales officer, manager, or admin creates a draft with `POST /api/v1/sales-orders`. The request supplies a customer, warehouse, product IDs, and positive decimal-string quantities. Prices are taken from the current product records.
2. Confirm and deduct stock with `POST /api/v1/sales-orders/:id/confirm`. The body can be omitted or `{}`. To record a payment in the same transaction, include `initial_payment` with a positive amount, method (`cash`, `bank`, or `mobile`), and optional reference. Amount accepts a decimal string or a JSON number; money is stored as BDT `NUMERIC(14,2)`.
3. Read the order and its payment totals at `GET /api/v1/sales-orders/:id`. Record later payments at `POST /api/v1/sales-orders/:id/payments`. Customer balances and their order/payment history are available through `GET /api/v1/customers/:id/ledger`.

Example confirmation:

```json
{"initial_payment":{"amount":"95000.00","method":"cash","reference":"CASH-001"}}
```

`GET /api/v1/dashboard/summary` provides sales, collections, receivables, inventory, and pending-transfer metrics. Sales and warehouse officers receive only the sections for their role; admin and manager receive all sections.

## Inventory and transfers flow

- Warehouse officers and admins can receive stock with `POST /api/v1/stock/in` and record signed corrections with `POST /api/v1/stock/adjustments`. An adjustment cannot reduce a balance below zero and writes a stock movement and audit record.
- `GET /api/v1/stock`, `/stock/availability`, and `/stock/movements` provide balances, product availability, and the stock ledger.
- Warehouse officers and admins can submit transfers with `POST /api/v1/stock-transfers`. Transfers remain pending until an assigned manager or admin approves them through `POST /api/v1/approvals/:id/decision`. Stock is checked and moved as part of approval.
- Products and customers are managed through `/api/v1/products` and `/api/v1/customers`; warehouses are listed at `/api/v1/warehouses`.

Stock and order quantities use `NUMERIC(14,3)`. Monetary values use `NUMERIC(14,2)`. The API returns these decimal values as strings.

## Leave and approvals

Employees submit leave through `POST /api/v1/leave`. Assigned managers or HR/admin approvers review requests through `/api/v1/approvals/pending` and `POST /api/v1/approvals/:id/decision`. Leave status and notifications are available through `/api/v1/leave/mine` and `/api/v1/notifications`.

## Tests

```sh
npm test
npm run test:integration
```

Integration tests require `DATABASE_URL_TEST` to point at a dedicated database whose name ends in `_test`. They run migrations and seed that database, and refuse to run if the test URL matches `DATABASE_URL`. Seeding truncates `stock_transfer_items`, `stock_transfers`, `payments`, `sales_order_items`, `sales_orders`, `stock_movements`, `warehouse_stock`, `customers`, `products`, `warehouses`, `audit_logs`, `approval_steps`, `attendance`, `approval_requests`, `approval_history`, `notifications`, `user_shifts`, `leave_requests`, `users`, `shifts`, and `departments`.
