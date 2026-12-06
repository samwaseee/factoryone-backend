# FactoryOne Backend

FactoryOne is a REST API for sales, inventory, warehouse transfers, customer payments, staff accounts, leave requests, approvals, and notifications. It is built with Node.js 20+, Express 5, PostgreSQL, Zod validation, and JWT bearer authentication.

The API is versioned under `/api/v1`. The complete endpoint reference, including request/response examples, filters, role requirements, and error behavior, is in [`docs/API.md`](docs/API.md). This README covers setup, configuration, operating workflows, and deployment.

## Requirements

- Node.js 20 or later
- npm (use the committed `package-lock.json`)
- PostgreSQL 14 or later

## Local setup

```sh
npm install
```

Copy `.env.example` to `.env`, set `DATABASE_URL` to a PostgreSQL database and set a private `JWT_SECRET`, then run:

```sh
cp .env.example .env
npm run db:migrate
npm run dev
```

On Windows PowerShell, use `Copy-Item .env.example .env`. Both `DATABASE_URL` and `JWT_SECRET` are required to start. In production, `JWT_SECRET` must contain at least 32 characters. The server listens on `PORT` (default `3000`) and binds to `0.0.0.0`.

The public liveness check is `GET http://localhost:3000/api/v1/health`; it does not query PostgreSQL. Swagger UI and OpenAPI JSON are disabled by default. Set `ENABLE_API_DOCS=true` to serve `/api-docs` and `/api-docs.json`.

## Configuration

| Variable | Required | Purpose |
| --- | --- | --- |
| `NODE_ENV` | No | Runtime mode; set to `production` when deployed. |
| `PORT` | No | HTTP port; defaults to `3000`. |
| `DATABASE_URL` | Yes | PostgreSQL connection string used by the app and database scripts. |
| `JWT_SECRET` | Yes | Token signing secret; at least 32 characters in production. |
| `JWT_EXPIRES_IN` | No | JWT lifetime; example is `8h`. |
| `CORS_ORIGINS` | No | Comma-separated exact browser origins; empty disables browser origins. |
| `ENABLE_API_DOCS` | No | Literal `true` enables Swagger UI and OpenAPI JSON. |
| `ENABLE_DEMO_ACCOUNTS` | No | Literal `true` enables `GET /api/v1/auth/demo-accounts`. |
| `ALLOW_SEED` | No | Must be `true` to allow the destructive seed command. |
| `SEED_PASSWORD` | For seeding | Password for seeded users; minimum 12 characters. |
| `DATABASE_URL_TEST` | For integration tests | Dedicated test DB URL; database name must end in `_test` and differ from `DATABASE_URL`. |
| `ADMIN_EMAIL` | For admin creation | Email used by `npm run create-admin`. |
| `ADMIN_PASSWORD` | For admin creation | Password used by `npm run create-admin`; minimum 12 characters. |

See [`.env.example`](.env.example) for defaults. Keep `.env` and production credentials out of version control.

### PostgreSQL SSL

Preserve the SSL query options provided by your database host. Current `pg-connection-string` behavior treats `sslmode=require` as `verify-full` (certificate and hostname verification). Use `sslmode=verify-full` to state this explicitly. To opt into libpq-compatible behavior, use `uselibpqcompat=true&sslmode=require`.

```text
postgresql://USER:PASSWORD@HOST/DATABASE?sslmode=verify-full
```

## Database lifecycle

Apply pending SQL migrations with `npm run db:migrate` (alias: `npm run migrate`). Migration files live in [`src/db/migrations`](src/db/migrations) and are tracked by the migration runner.

### Seed demo data

Seeding truncates and resets application tables before inserting departments, shifts, ten demo users, products, warehouses, stock, and customers. Use only a disposable local/test database. The command prints its target host/database; verify it before proceeding. It refuses unless `ALLOW_SEED=true` and `SEED_PASSWORD` is at least 12 characters.

```sh
# Set ALLOW_SEED=true and SEED_PASSWORD privately in .env or the shell.
npm run db:seed
```

The seed command is never run automatically at startup or deployment.

### Create an administrator

Set `ADMIN_EMAIL` and `ADMIN_PASSWORD` privately; the password must be at least 12 characters. Then run:

```sh
npm run create-admin
```

It creates an admin account or, if that email already exists, changes the account role to admin, activates it, and replaces its password. To set an account password interactively without echoing it, run `npm run set-password -- admin@example.com`. The script confirms the target database.

## Run the API

```sh
npm run dev       # development with nodemon
npm start         # Node.js process
```

All successful responses use `{ "success": true, "data": ..., "message": "..." }`; errors use `{ "success": false, "data": ..., "message": "..." }`. Send JSON bodies with `Content-Type: application/json`. Authenticated requests use `Authorization: Bearer <token>`.

## Authentication and roles

Log in through `POST /api/v1/auth/login` with an email or employee ID. `POST /api/v1/auth/register` creates a pending employee account; an admin must approve it before login. Pending, rejected, and disabled accounts receive lifecycle errors after password verification.

Roles are `admin`, `manager`, `sales_officer`, `warehouse_officer`, `hr_officer`, `employee`, and `transporter`. Access is enforced per endpoint. Sales officers are scoped to their own sales and payment data where documented. Sales mutations are available to sales officers and managers; stock receipt/adjustment mutations are available to warehouse officers.

Optional seeded demo accounts all use `SEED_PASSWORD`:

| Role | Email |
| --- | --- |
| Admin | `admin@factoryone.com` |
| Manager | `manager@factoryone.com` |
| Sales officer | `sales_officer@factoryone.com` |
| Warehouse officer | `warehouse_officer@factoryone.com` |
| Employee | `employee@factoryone.com` |
| HR officer | `hr_officer@factoryone.com` |
| Transporter | `transporter@factoryone.com` |

These accounts are for development/test only. The public demo-account listing is separately disabled unless `ENABLE_DEMO_ACCOUNTS=true`.

## Feature workflows

### Sales and collections

1. Sales officers/managers create a draft using `POST /api/v1/sales-orders`. Prices come from current product records; the request specifies customer, warehouse, products, and positive quantities.
2. `POST /api/v1/sales-orders/:id/confirm` checks stock and customer credit, deducts inventory, and confirms the order in one transaction. It can also record an initial payment atomically.
3. Record later order payments with `POST /api/v1/sales-orders/:id/payments`. Alternatively, `POST /api/v1/customers/:id/receipts` allocates a receipt oldest-first across open orders visible to the caller.
4. Review orders, balances, payment history, and ledgers through sales-order detail, `GET /api/v1/payments`, `GET /api/v1/customers/:id/ledger`, and `GET /api/v1/customers/:id/open-orders`.

Payment and receipt requests may include a UUID `request_id` for idempotent retries. Repeating the same request by the same user returns the original result; a different request reusing that key returns `409`.

### Inventory and transfers

- Warehouse officers receive stock at `POST /api/v1/stock/in` and record signed adjustments at `POST /api/v1/stock/adjustments`. Adjustments require a reason and cannot make stock negative. Each operation creates stock movement history.
- Warehouse officers, managers, and admins can read balances and movements. Sales officers can read product availability.
- Warehouse officers submit transfers using `POST /api/v1/stock-transfers`. An assigned manager or admin approves through `POST /api/v1/approvals/:id/decision`; stock moves during approval. The requester can cancel a pending transfer.
- Products, customers, and warehouses are managed through `/api/v1/products`, `/api/v1/customers`, and `/api/v1/warehouses`, subject to endpoint-specific role rules.

### Staff, leave, approvals, notifications

- Admins manage signups, roles, account status, and audit records through `/api/v1/admin`.
- Employees submit and cancel pending leave requests. Approvals and history are available through `/api/v1/approvals`; assigned approvers or admins make decisions.
- Authenticated users can read and mark their own notifications through `/api/v1/notifications`.
- Dashboard summaries are available to admins, managers, sales officers, and warehouse officers. Sections vary by role; sales officers see their own sales measures.

## API conventions

- Base path: `/api/v1`; health check: `GET /api/v1/health`.
- Pagination defaults to `page=1`, `limit=20`, with a maximum limit of 100.
- Money uses PostgreSQL `NUMERIC(14,2)`; quantities use `NUMERIC(14,3)`. API decimals are strings (for example, `"95000.00"` and `"2.000"`) to avoid floating-point rounding. Order confirmation's optional initial payment also accepts a JSON number with at most two decimal places; payment/receipt endpoints expect strings.
- Timestamps use ISO-8601; date-only filters use `YYYY-MM-DD`.
- Common status codes: `400` invalid input, `401` unauthenticated, `403` forbidden, `404` missing route/record, `409` business/state conflict, `429` rate limit, `500` unexpected error. Database internals are not returned to clients.
- Swagger UI/OpenAPI are available only when `ENABLE_API_DOCS=true`.

The full route catalogue, schemas, role requirements, query filters, and examples are in [`docs/API.md`](docs/API.md).

## Development commands

| Command | Description |
| --- | --- |
| `npm run dev` | Start with nodemon. |
| `npm start` | Start with Node.js. |
| `npm run db:migrate` / `npm run migrate` | Apply migrations. |
| `npm run db:seed` / `npm run seed` | Destructive, guarded demo seed. |
| `npm run create-admin` | Create/update the configured admin. |
| `npm run set-password -- <email>` | Interactively change an account password. |
| `npm test` | Unit tests for sales/inventory. |
| `npm run test:integration` | Database-backed sales flow integration test. |

Integration tests require `DATABASE_URL_TEST` to point to a dedicated database whose name ends in `_test`; it must not match `DATABASE_URL`. The test runner migrates and seeds this database, truncating its application tables.

## Deploy to Render and Neon

1. Create a Neon PostgreSQL database and a Render web service connected to this repository.
2. Set Render variables: `NODE_ENV=production`, Neon `DATABASE_URL` (preserve SSL options; a pooled URL can be used), a private `JWT_SECRET` of at least 32 characters, `ENABLE_DEMO_ACCOUNTS=false`, and `CORS_ORIGINS` to exact comma-separated frontend origins (or empty if there is no browser client).
3. Use build command `npm ci` and start command `npm start`. Render supplies `PORT`; the app binds to `0.0.0.0` and trusts the first proxy.
4. Set health check path to `/api/v1/health`.
5. Apply schema changes from a trusted environment with production `DATABASE_URL` using `npm run migrate`.
6. Set `ADMIN_EMAIL` and a private `ADMIN_PASSWORD` of at least 12 characters, then run `npm run create-admin` against production once. Remove the setup credentials from the execution environment afterward.

Never seed production or include seeding in startup/deployment: the seed command truncates application data and is intended for disposable databases only.

## Project layout

```text
src/
  app.js             Express middleware, CORS, docs, route mounting
  server.js          Environment validation and HTTP lifecycle
  routes/            Route definitions, validation, authorization
  controllers/       HTTP handlers
  services/          Business logic and transactions
  middleware/        Authentication, authorization, error handling
  db/                PostgreSQL pool, migrations, seed
  utils/             Validation, pagination, errors, async wrapper
scripts/             Admin and password utilities
test/                Unit tests
tests/               Database-backed integration tests
docs/API.md          Full API reference
```
