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

Set `DATABASE_URL` in `.env` to a PostgreSQL database you can modify. Set `JWT_SECRET` to a long, private random value (at least 32 characters in production). The example config uses port `3000`, allows no browser origins by default, and keeps demo accounts disabled.

Apply migrations:

```sh
npm run db:migrate
```

Configure ALLOW_SEED=true and a SEED_PASSWORD of at least 12 characters privately in the environment, then load the seed data:

```sh
npm run db:seed
```

The seed command requires ALLOW_SEED=true and a SEED_PASSWORD of at least 12 characters. It prints the target host/database, resets the application tables, and inserts demo users, products, warehouses, stock balances, and customers. It never prints the password. Use it only with a development or dedicated test database.

Start the API:

```sh
npm run dev
```

Swagger UI and its OpenAPI JSON are disabled by default. Set `ENABLE_API_DOCS=true` to serve `/api-docs` and `/api-docs.json`.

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

All seeded demo accounts use the password supplied through SEED_PASSWORD when seeding. Change an existing account password with `npm run set-password -- <email>`; the script confirms the database target and reads the new password without echoing it.

| Role | Email |
| --- | --- |
| Admin | `admin@factoryone.com` |
| Manager | `manager@factoryone.com` |
| Sales officer | `sales_officer@factoryone.com` |
| Warehouse officer | `warehouse_officer@factoryone.com` |
| Employee | `employee@factoryone.com` |
| HR officer | `hr_officer@factoryone.com` |
| Transporter | `transporter@factoryone.com` |

Log in at `POST /api/v1/auth/login` with the SEED_PASSWORD value configured when seeding. Use the returned `data.token` as `Authorization: Bearer <token>` on authenticated routes.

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

## Deploy to Render + Neon

Create a Render web service connected to this repository and a Neon PostgreSQL database. Set these Render environment variables:

- `NODE_ENV=production`
- `DATABASE_URL` to the Neon connection string (preserve its SSL query options; use the pooled Neon URL if desired)
- `JWT_SECRET` to a private random value of at least 32 characters
- `ENABLE_DEMO_ACCOUNTS=false`
- `CORS_ORIGINS` to comma-separated exact browser origins, or leave it empty if no browser clients should call the API

Render supplies `PORT`; the server binds to `0.0.0.0` and trusts the first proxy. Set the Render health check path to `/api/v1/health`.

Use build command `npm ci` and start command `npm start`. Run schema changes from a trusted PC against the production URL with `DATABASE_URL` set to the Neon URL:

```sh
npm run migrate
```

Set ADMIN_EMAIL and ADMIN_PASSWORD (at least 12 characters) in the environment, then create the initial admin with `npm run create-admin`. To rotate an existing account password, use `npm run set-password -- <email>`.

The `seed` command truncates application tables. It is never part of deployment or startup; only run it manually against a disposable database after setting `ALLOW_SEED=true`, and verify its printed target first.
