# FactoryOne Mobile API

Base path: `/api/v1`. Send JSON bodies with `Content-Type: application/json`. Authenticated routes use `Authorization: Bearer <token>` from `POST /auth/login`.

The pre-existing endpoint examples below were captured from this app running against `DATABASE_URL_TEST` on 2026-11-28. The dashboard and stock adjustment examples are illustrative response shapes. The login token is redacted; its type and surrounding response are unchanged. All successful API responses use `{ "success": true, "data": ..., "message": "..." }`.

## Data types

- IDs are JSON integers, except stock movement `id`, which is a JSON string because it is a PostgreSQL `BIGSERIAL`.
- Money uses `NUMERIC(14,2)` and is sent and returned as a decimal **string**, such as `"95000.00"`.
- Stock and order quantities use `NUMERIC(14,3)` and are sent and returned as decimal **strings**, such as `"2.000"`.
- Timestamps are ISO-8601 strings. Optional database values can be `null`.
- Paginated list routes default to `page=1` and `limit=20`; limit is clamped to 1–100.

## Errors

All errors have this envelope. `data` is `null` unless an operation supplies conflict details or Zod validation errors. Zod validation failures keep the `Invalid body`, `Invalid query`, or `Invalid params` message and include dotted field paths with safe validation messages in `data.errors`. Default regex validation messages are normalized to `Invalid format`; custom regex messages are retained.

```json
{"success":false,"data":null,"message":"Forbidden"}
```

Observed examples from the test database:

```json
{"success":false,"data":null,"message":"Invalid body"}
```

For example, an initial payment with more than two decimal places returns:

```json
{"success":false,"data":{"errors":[{"field":"initial_payment.amount","message":"Invalid input"}]},"message":"Invalid body"}
```

```json
{"success":false,"data":null,"message":"Authentication required"}
```

```json
{"success":false,"data":null,"message":"Forbidden"}
```

```json
{"success":false,"data":null,"message":"Customer not found"}
```

```json
{"success":false,"data":{"shortages":[{"product_id":1,"product_name":"TMT Bar 10mm","requested":"20.000","available":"12.000"}]},"message":"Insufficient stock for sales order"}
```

```json
{"success":false,"data":{"credit_limit":"1000000.00","outstanding":"0.00","order_total":"1045000.00"},"message":"Customer credit limit would be exceeded"}
```

```json
{"success":false,"data":{"paid_amount":"50000.00","outstanding_amount":"140000.00"},"message":"Payment exceeds the outstanding amount"}
```

`400` means invalid input (including database check-constraint violations), `401` means missing/invalid authentication, `403` means the authenticated role or user is not allowed, `404` means the requested record/route was not found, and `409` means a state or balance conflict (including duplicate values and foreign-key violations). Database error details are not returned to clients. Unhandled server/database errors return `500` with message `Internal server error`.

Lifecycle login failures after a correct password include a `code` field: `ACCOUNT_PENDING`, `ACCOUNT_REJECTED`, or `ACCOUNT_DISABLED`. Invalid identifiers and incorrect passwords continue to return the same `401` response without a code.

## Health

### `GET /health`

- **Roles:** Public.
- **Query/body:** None.
- **Success:** `200` with `{"success":true,"data":{"status":"ok"}}`.
- This is an API liveness check and does not query PostgreSQL.

## Dashboard

### `GET /dashboard/summary`

- **Roles:** `admin`, `manager`, `sales_officer`, `warehouse_officer`. Other roles receive `403`.
- **Body:** None.
- **Success:** `200`; errors: `401`, `403`.
- Sales and collections use the Asia/Dhaka day and month. Sales include confirmed orders by `confirmed_at`; collections include payments on confirmed orders by `received_at`. Receivables sum positive confirmed order balances.
- Admins and managers receive every section. Sales officers receive their own sales, collections, and receivables; `inventory` and `transfers` are `null`. Warehouse officers receive inventory and transfers; `sales`, `collections`, and `receivables` are `null`.
- `low_stock_count` includes all qualifying active product/warehouse rows. `low_stock_items` shows up to ten items ordered by lowest quantity-to-reorder-level ratio. Money and quantities are decimal strings.

Admin and manager response shape:

```json
{"success":true,"data":{"as_of":"2026-11-29T05:30:00.000Z","sales":{"today_total":"190000.00","month_total":"950000.00","today_orders":1,"month_orders":5},"collections":{"today_total":"50000.00","month_total":"250000.00"},"receivables":{"total_outstanding":"700000.00","customers_with_dues":3},"inventory":{"low_stock_count":1,"low_stock_items":[{"warehouse_id":2,"warehouse_name":"Dhaka Depot","product_id":1,"sku":"TMT-10","product_name":"TMT Bar 10mm","quantity":"12.000","reorder_level":"20.000","unit":"tonne"}]},"transfers":{"pending_count":2}},"message":"Dashboard summary retrieved successfully"}
```

Sales officer response shape (totals are scoped to the caller's orders):

```json
{"success":true,"data":{"as_of":"2026-11-29T05:30:00.000Z","sales":{"today_total":"190000.00","month_total":"950000.00","today_orders":1,"month_orders":5},"collections":{"today_total":"50000.00","month_total":"250000.00"},"receivables":{"total_outstanding":"700000.00","customers_with_dues":3},"inventory":null,"transfers":null},"message":"Dashboard summary retrieved successfully"}
```

Warehouse officer response shape:

```json
{"success":true,"data":{"as_of":"2026-11-29T05:30:00.000Z","sales":null,"collections":null,"receivables":null,"inventory":{"low_stock_count":1,"low_stock_items":[{"warehouse_id":2,"warehouse_name":"Dhaka Depot","product_id":1,"sku":"TMT-10","product_name":"TMT Bar 10mm","quantity":"12.000","reorder_level":"20.000","unit":"tonne"}]},"transfers":{"pending_count":2}},"message":"Dashboard summary retrieved successfully"}
```

## Authentication

### `POST /auth/login`

- **Roles:** Public.
- **Query:** None.
- **Body:** `identifier` string (email address or employee ID, up to 255 characters), `password` string. The legacy `email` string field (email address, up to 255 characters) remains supported for installed apps; send either `identifier` or `email`.
- **Success:** `200`; errors: `400`, `401`, `403` (`ACCOUNT_PENDING`, `ACCOUNT_REJECTED`, or `ACCOUNT_DISABLED` after password verification).

```json
{"success":true,"data":{"token":"<redacted captured test JWT>","user":{"id":5,"employee_id":"EMP-0005","name":"Demo Sales Officer","email":"sales_officer@factoryone.com","role":"sales_officer","is_active":true,"phone":null,"designation":null,"department_id":2,"manager_id":null}},"message":"Login successful"}
```

### `POST /auth/register`

- **Roles:** Public.
- **Body:** `name` (2–100 characters), `email` (valid email; normalized to lowercase), `password` (10–72 characters), and optional `phone` and `note` (up to 300 characters). Unknown fields, including client-supplied `role` or `status`, are rejected.
- New accounts are created as `employee` with `pending` status and no employee ID. A notification is sent to every active admin, and the request is rate-limited to five attempts per IP per hour.
- **Success:** Always `202`, including for an already registered email; the response does not reveal whether the email exists. Errors: `400`, `429`.

```json
{"success":true,"data":{"message":"Request received. An admin will review it."},"message":"Request received. An admin will review it."}
```

### `GET /auth/me`

- **Roles:** Any authenticated role.
- **Query/body:** None.
- **Success:** `200`; errors: `401`, `404`.

```json
{"success":true,"data":{"id":5,"employee_id":"EMP-0005","name":"Demo Sales Officer","email":"sales_officer@factoryone.com","role":"sales_officer","is_active":true,"phone":null,"designation":null,"department_id":2,"manager_id":null,"department_name":"Logistics","manager_name":null},"message":"Profile retrieved successfully"}
```

### `GET /auth/demo-accounts`

- **Roles:** Public; disabled by default. Set `ENABLE_DEMO_ACCOUNTS=true` to enable it; otherwise the route returns `404`.
- **Query/body:** None.
- **Success:** `200`; errors: `404` when disabled.

```json
{"success":true,"data":[{"email":"admin@factoryone.com","employee_id":"EMP-0007","name":"Demo Admin","role":"admin"},{"email":"manager@factoryone.com","employee_id":"EMP-0001","name":"Demo Manager","role":"manager"},{"email":"sales_officer@factoryone.com","employee_id":"EMP-0005","name":"Demo Sales Officer","role":"sales_officer"},{"email":"warehouse_officer@factoryone.com","employee_id":"EMP-0004","name":"Demo Warehouse Officer","role":"warehouse_officer"}],"message":"Demo accounts retrieved successfully"}
```

## Admin user management

Every endpoint in this section requires an authenticated `admin` token. User responses never include password hashes. Pending and rejected users may have a `null` employee ID; approval assigns the ID using the existing employee-ID sequence.

### `GET /admin/overview`

- **Success:** `200`; errors: `401`, `403`.
- Returns `generated_at` (ISO timestamp), user status totals and active users by role, plus up to three newest pending sign-ups. Pending signup notes are truncated to 120 characters.
- `activity_today` counts successful/failed logins and registrations from audit logs, orders by `created_at`, payments by `received_at`, and stock movements by `created_at` using Asia/Dhaka day boundaries. `failed_logins_24h` is a separate rolling 24-hour count.
- `recent_audit` contains up to eight entries, newest first. Authentication audit entries have null actor/entity identifiers and null summaries. User-action summaries include only role, employee ID, or reason; other actions have a null summary.

### `GET /admin/users`

- **Query:** Optional `status` (`pending`, `active`, `rejected`, `disabled`), `role`, `search` (name, email, employee ID, or phone), `page`, and `limit` (clamped to 100).
- **Success:** `200`; errors: `400`, `401`, `403`.
- Items contain `id`, `employee_id`, `name`, `email`, `phone`, `role`, `status`, `signup_note`, `manager_id`, `rejection_reason`, `created_at`, and `approved_at`. Results are sorted newest first.

### `GET /admin/users/{id}`

- **Success:** `200`; errors: `401`, `403`, `404`.
- Returns the same safe user fields as the list endpoint.

### `POST /admin/users/{id}/approve`

- **Body:** Required `role` (`sales_officer`, `manager`, `warehouse_officer`, `hr_officer`, `employee`, or `transporter`); optional `manager_id`, which must identify an active manager. `admin` is not an allowed approval role.
- Only pending users can be approved. Approval activates the account, assigns an employee ID, records the admin and approval time, and notifies the user.
- **Success:** `200`; errors: `400` (invalid role/manager), `401`, `403`, `404`, `409` (not pending).

### `POST /admin/users/{id}/reject`

- **Body:** Required `reason` (3–300 characters). Only pending users can be rejected.
- **Success:** `200`; errors: `400`, `401`, `403`, `404`, `409` (not pending).

### `PATCH /admin/users/{id}`

- **Body:** Optional `role` (same allowed roles as approval) and/or `status` (`active` or `disabled`); at least one field is required. Only active or disabled users can be updated. Admins cannot change their own role/status or another admin's role/status.
- **Success:** `200`; errors: `400`, `401`, `403`, `404`, `409` (unsupported state or protected admin account).

### `GET /admin/audit-logs`

- **Query:** Optional `action`, `actor_id`, `from`, `to`, `page`, and `limit` (clamped to 100). Results are newest first and include actor name and employee ID when available.
- **Success:** `200`; errors: `400`, `401`, `403`.

Audit records include registration, login success/failure, approval, rejection, role changes, and enable/disable actions. Login audit metadata contains the identifier only, never the supplied password.

## Customers

Customer reads are available to `sales_officer`, `manager`, and `admin`; customer writes are available to `sales_officer` and `manager` only. Customer credit values are decimal strings.

### `GET /customers`

- **Roles:** `sales_officer`, `manager`, `admin`.
- **Query:** `page` integer, `limit` integer, `search` string (matches customer name; all optional).
- **Body:** None.
- **Success:** `200`; errors: `400`, `401`, `403`.

```json
{"success":true,"data":{"items":[{"id":7,"name":"API Example Customer","phone":"+8801711112222","address":"Agrabad, Chattogram","credit_limit":"10000000.00","is_active":true,"created_by":5,"created_at":"2026-11-28T05:30:46.878Z"}],"page":1,"limit":20,"total":1},"message":"Customers retrieved successfully"}
```

### `POST /customers`

- **Roles:** `sales_officer`, `manager`.
- **Body:** `name` string required; `phone` string, `address` string, `credit_limit` decimal string optional (defaults to `"0"`).
- **Success:** `201`; errors: `400`, `401`, `403`.

Request:

```json
{"name":"API Example Customer","phone":"+8801711112222","address":"Agrabad, Chattogram","credit_limit":"10000000.00"}
```

Response:

```json
{"success":true,"data":{"id":7,"name":"API Example Customer","phone":"+8801711112222","address":"Agrabad, Chattogram","credit_limit":"10000000.00","is_active":true,"created_by":5,"created_at":"2026-11-28T05:30:46.878Z"},"message":"Customer created successfully"}
```

### `GET /customers/:id`

- **Roles:** `sales_officer`, `manager`, `admin`.
- **Path:** `id` positive integer.
- **Body:** None.
- **Success:** `200`; errors: `400`, `401`, `403`, `404`.
- `total_ordered` sums confirmed orders only; `total_paid` sums their payments, and `outstanding` sums their unpaid balances. These SQL-computed decimal strings satisfy `total_ordered - total_paid = outstanding`.

```json
{"success":true,"data":{"id":7,"name":"API Example Customer","phone":"+8801711112233","address":"Agrabad, Chattogram","credit_limit":"10000000.00","is_active":true,"created_by":5,"created_at":"2026-11-28T05:30:46.878Z","total_ordered":"190000.00","total_paid":"50000.00","outstanding":"140000.00"},"message":"Customer retrieved successfully"}
```

### `PATCH /customers/:id`

- **Roles:** `sales_officer`, `manager`.
- **Path:** `id` positive integer.
- **Body:** Any non-empty subset of `name` string, `phone` string, `address` string, `credit_limit` decimal string, `is_active` boolean.
- **Success:** `200`; errors: `400`, `401`, `403`, `404`.

Request:

```json
{"phone":"+8801711112233"}
```

Response:

```json
{"success":true,"data":{"id":7,"name":"API Example Customer","phone":"+8801711112233","address":"Agrabad, Chattogram","credit_limit":"10000000.00","is_active":true,"created_by":5,"created_at":"2026-11-28T05:30:46.878Z"},"message":"Customer updated successfully"}
```

## Products

`sales_officer`, `warehouse_officer`, `manager`, and `admin` can read. `warehouse_officer` and `admin` can create/update. Product prices and reorder quantities are decimal strings.

### `GET /products`

- **Query:** `page` integer, `limit` integer, `search` string (case-insensitive partial match against product name or SKU; all optional).
- **Body:** None.
- **Success:** `200`; errors: `400`, `401`, `403`.

```json
{"success":true,"data":{"items":[{"id":2,"sku":"TMT-12","name":"TMT Bar 12mm","unit":"tonne","unit_price":"95000.00","reorder_level":"20.000","is_active":true,"created_at":"2026-11-28T05:30:42.325Z"}],"page":1,"limit":20,"total":1},"message":"Products retrieved successfully"}
```

### `POST /products`

- **Body:** `sku` string, `name` string, `unit_price` decimal string required; `unit` string defaults to `"tonne"`; `reorder_level` decimal string defaults to `"0"`.
- **Success:** `201`; errors: `400`, `401`, `403`, `409` (duplicate SKU: `"A product with this SKU already exists"`).

Request:

```json
{"sku":"DOC-EXAMPLE-01","name":"API Example Product","unit":"tonne","unit_price":"12345.00","reorder_level":"5.000"}
```

Response:

```json
{"success":true,"data":{"id":6,"sku":"DOC-EXAMPLE-01","name":"API Example Product","unit":"tonne","unit_price":"12345.00","reorder_level":"5.000","is_active":true,"created_at":"2026-11-28T05:30:47.206Z"},"message":"Product created successfully"}
```

### `PATCH /products/:id`

- **Path:** `id` positive integer.
- **Body:** Any non-empty subset of `sku` string, `name` string, `unit` string, `unit_price` decimal string, `reorder_level` decimal string, `is_active` boolean. Omitted fields are preserved.
- **Success:** `200`; errors: `400`, `401`, `403`, `404`, `409` (duplicate SKU: `"A product with this SKU already exists"`).

Request:

```json
{"unit_price":"12346.00"}
```

Response:

```json
{"success":true,"data":{"id":6,"sku":"DOC-EXAMPLE-01","name":"API Example Product","unit":"tonne","unit_price":"12346.00","reorder_level":"5.000","is_active":true,"created_at":"2026-11-28T05:30:47.206Z"},"message":"Product updated successfully"}
```

## Warehouses

### `GET /warehouses`

- **Roles:** Any authenticated role.
- **Query:** `page` integer, `limit` integer, `search` string (matches warehouse name; all optional).
- **Body:** None.
- **Success:** `200`; errors: `400`, `401`.

```json
{"success":true,"data":{"items":[{"id":1,"name":"Chattogram Main Warehouse","location":"Chattogram","is_active":true,"created_at":"2026-11-28T05:30:42.325Z"}],"page":1,"limit":20,"total":1},"message":"Warehouses retrieved successfully"}
```

### `POST /warehouses`

- **Roles:** `admin`.
- **Body:** `name` string required; `location` string optional.
- **Success:** `201`; errors: `400`, `401`, `403`.

Request:

```json
{"name":"API Example Warehouse","location":"Dhaka"}
```

Response:

```json
{"success":true,"data":{"id":3,"name":"API Example Warehouse","location":"Dhaka","is_active":true,"created_at":"2026-11-28T05:30:47.424Z"},"message":"Warehouse created successfully"}
```

## Stock

`warehouse_officer`, `manager`, and `admin` can read stock; only `warehouse_officer` can receive or adjust stock. Quantities are decimal strings in tonnes (or the product's configured unit).

### `GET /stock`

- **Roles:** `warehouse_officer`, `manager`, `admin`.
- **Query:** optional `warehouse_id` and `product_id` positive integers; `page` and `limit` integers.
- **Body:** None.
- **Success:** `200`; errors: `400`, `401`, `403`.

```json
{"success":true,"data":{"items":[{"warehouse_id":1,"warehouse_name":"Chattogram Main Warehouse","product_id":2,"sku":"TMT-12","product_name":"TMT Bar 12mm","unit":"tonne","quantity":"240.000","reorder_level":"20.000","low_stock":false,"updated_at":"2026-11-28T05:30:42.325Z"}],"page":1,"limit":20,"total":1},"message":"Stock balances retrieved successfully"}
```

### `GET /stock/availability`

- **Roles:** `sales_officer`, `warehouse_officer`, `manager`, `admin`.
- **Query:** optional `warehouse_id` and `product_id` positive integers, `search` string (matches product name or SKU), `page`, `limit`.
- **Body:** None.
- **Success:** `200`; errors: `400`, `401`, `403`.
- Each item contains only warehouse/product IDs and names, SKU, unit, `unit_price`, `available_quantity`, and `availability_status`. Money and quantity are decimal strings. Status is `out_of_stock` when quantity is zero, otherwise `low` when quantity is at or below the product reorder threshold, else `in_stock`. With `warehouse_id`, active products without a balance row are included as `0.000` / `out_of_stock`.

```json
{"success":true,"data":{"items":[{"warehouse_id":2,"warehouse_name":"Dhaka Depot","product_id":1,"sku":"TMT-10","product_name":"TMT Bar 10mm","unit":"tonne","unit_price":"92000.00","available_quantity":"12.000","availability_status":"low"}],"page":1,"limit":20,"total":1},"message":"Stock availability retrieved successfully"}
```

### `GET /stock/movements`

- **Roles:** `warehouse_officer`, `manager`, `admin`.
- **Query:** optional `warehouse_id` and `product_id` positive integers; `page` and `limit` integers. Results are newest first.
- **Body:** None.
- **Success:** `200`; errors: `400`, `401`, `403`.

```json
{"success":true,"data":{"items":[{"id":"2","warehouse_id":1,"product_id":2,"movement_type":"stock_in","quantity_change":"240.000","balance_after":"240.000","reference_type":null,"reference_id":null,"note":"Opening stock","created_by":4,"created_at":"2026-11-28T05:30:42.325Z","warehouse_name":"Chattogram Main Warehouse","sku":"TMT-12","product_name":"TMT Bar 12mm","unit":"tonne"}],"page":1,"limit":20,"total":1},"message":"Stock movements retrieved successfully"}
```

### `POST /stock/in`

- **Roles:** `warehouse_officer`.
- **Body:** `warehouse_id` integer, `product_id` integer, `quantity` positive decimal string required; `note` string optional.
- **Success:** `201`; errors: `400`, `401`, `403`, `404`, `409` (inactive product or warehouse).

Request:

```json
{"warehouse_id":1,"product_id":2,"quantity":"1.125","note":"API documentation example receipt"}
```

Response:

```json
{"success":true,"data":{"balance":"241.125","movement":{"id":"11","warehouse_id":1,"product_id":2,"movement_type":"stock_in","quantity_change":"1.125","balance_after":"241.125","reference_type":null,"reference_id":null,"note":"API documentation example receipt","created_by":4,"created_at":"2026-11-28T05:30:47.749Z"}},"message":"Stock received successfully"}
```

### `POST /stock/adjustments`

- **Roles:** `warehouse_officer`.
- **Body:** `warehouse_id` and `product_id` positive integers, `quantity_change` a non-zero signed decimal string with up to three fractional digits, and required `reason` string of at least three characters.
- **Success:** `201`; errors: `400`, `401`, `403`, `404`, `409` (inactive product/warehouse or the resulting balance would be negative).
- The balance, `adjustment` stock movement, and audit log are written in one transaction. A missing balance row starts at zero for positive adjustments.

Request:

```json
{"warehouse_id":1,"product_id":2,"quantity_change":"-0.500","reason":"Cycle count correction"}
```

Response:

```json
{"success":true,"data":{"balance":"239.500","movement":{"id":"12","warehouse_id":1,"product_id":2,"movement_type":"adjustment","quantity_change":"-0.500","balance_after":"239.500","reference_type":"adjustment","reference_id":null,"note":"Cycle count correction","created_by":4,"created_at":"2026-11-29T05:30:00.000Z"}},"message":"Stock adjusted successfully"}
```

## Stock transfers

Only `warehouse_officer` can submit transfers. Submission rejects any item that exceeds the current source-warehouse balance with `409` and a `data.shortages` array; no transfer or item rows are created. A valid submission creates a pending approval request and notifies an active manager with the fewest pending approvals; an active admin is selected if no manager is available. Warehouse officers can list and view only their own transfers; managers and admins can view all. Inventory is not reserved when a transfer is submitted, so stock is checked again at approval time with row locks.

### `POST /stock-transfers`

- **Roles:** `warehouse_officer`.
- **Body:** `from_warehouse_id` and `to_warehouse_id` positive integers, which must differ; `items` is a non-empty array of unique `{ product_id, quantity }` entries; `quantity` is a positive decimal string with up to three fractional digits; optional `note` string.
- **Success:** `201`; errors: `400`, `401`, `403`, `404`, `409` (inactive warehouse or product).

Request:

```json
{"from_warehouse_id":1,"to_warehouse_id":2,"items":[{"product_id":2,"quantity":"30"}],"note":"Integration approval transfer"}
```

Captured response:

```json
{"success":true,"data":{"id":1,"transfer_no":"TR-000001","from_warehouse_id":1,"to_warehouse_id":2,"status":"pending","note":"Integration approval transfer","requested_by":4,"created_at":"2026-11-28T13:31:13.163Z","decided_at":null,"approval_id":2},"message":"Stock transfer submitted successfully"}
```

### `GET /stock-transfers`

- **Roles:** `warehouse_officer`, `manager`, `admin`. Warehouse officers see their own records only; managers and admins see all.
- **Query:** optional `status` (`pending`, `approved`, `rejected`, `cancelled`), `page`, and `limit`.
- **Success:** `200`; errors: `400`, `401`, `403`.

Captured response:

```json
{"success":true,"data":{"items":[{"id":3,"transfer_no":"TR-000003","from_warehouse_id":1,"to_warehouse_id":2,"status":"pending","note":null,"requested_by":4,"created_at":"2026-11-28T13:31:17.842Z","decided_at":null,"from_warehouse_name":"Chattogram Main Warehouse","to_warehouse_name":"Dhaka Depot","requester_name":"Demo Warehouse Officer","item_count":1},{"id":2,"transfer_no":"TR-000002","from_warehouse_id":1,"to_warehouse_id":2,"status":"rejected","note":null,"requested_by":4,"created_at":"2026-11-28T13:31:16.145Z","decided_at":"2026-11-28T13:31:16.938Z","from_warehouse_name":"Chattogram Main Warehouse","to_warehouse_name":"Dhaka Depot","requester_name":"Demo Warehouse Officer","item_count":1},{"id":1,"transfer_no":"TR-000001","from_warehouse_id":1,"to_warehouse_id":2,"status":"approved","note":"Integration approval transfer","requested_by":4,"created_at":"2026-11-28T13:31:13.163Z","decided_at":"2026-11-28T13:31:14.444Z","from_warehouse_name":"Chattogram Main Warehouse","to_warehouse_name":"Dhaka Depot","requester_name":"Demo Warehouse Officer","item_count":1}],"page":1,"limit":20,"total":3},"message":"Stock transfers retrieved successfully"}
```

### `GET /stock-transfers/:id`

- **Roles:** `warehouse_officer`, `manager`, `admin`; warehouse officers can view only their own transfers.
- **Success:** `200`; errors: `400`, `401`, `403`, `404`.
- The response includes transfer items with product name, SKU, and unit, plus the approval ID, approver, status, comment, decision time, and history.

Captured response:

```json
{"success":true,"data":{"id":1,"transfer_no":"TR-000001","from_warehouse_id":1,"to_warehouse_id":2,"status":"pending","note":"Integration approval transfer","requested_by":4,"created_at":"2026-11-28T13:31:13.163Z","decided_at":null,"from_warehouse_name":"Chattogram Main Warehouse","to_warehouse_name":"Dhaka Depot","requester_name":"Demo Warehouse Officer","approval_id":2,"approval_status":"pending","approval_comment":null,"approval_decided_at":null,"approver_name":"Demo Manager","items":[{"product_id":2,"product_name":"TMT Bar 12mm","sku":"TMT-12","unit":"tonne","quantity":"30.000"}],"approval":{"id":2,"approver_name":"Demo Manager","status":"pending","comment":null,"decided_at":null,"history":[{"id":3,"actor_id":4,"actor_name":"Demo Warehouse Officer","action":"submitted","comment":null,"created_at":"2026-11-28T13:31:13.163Z"}]}},"message":"Stock transfer retrieved successfully"}
```

### `POST /stock-transfers/:id/cancel`

- **Roles:** Authenticated requester only; the transfer and linked approval must both be pending.
- **Body:** Empty.
- **Success:** `200`; errors: `401`, `403`, `404`, `409`.

Captured response:

```json
{"success":true,"data":{"id":6,"transfer_no":"TR-000006","from_warehouse_id":1,"to_warehouse_id":2,"status":"cancelled","note":null,"requested_by":4,"created_at":"2026-11-28T13:31:22.960Z","decided_at":"2026-11-28T13:31:23.700Z"},"message":"Stock transfer cancelled successfully"}
```

Approvers decide through `POST /approvals/:id/decision`. For example, the captured approval decision was:

```json
{"success":true,"data":{"id":2,"type":"stock_transfer","reference_id":1,"requester_id":4,"approver_id":1,"status":"approved","comment":null,"created_at":"2026-11-28T13:31:13.163Z","decided_at":"2026-11-28T13:31:14.444Z"},"message":"Request approved successfully"}
```

An insufficient-stock response during submission or approval is `409` with this shape:

```json
{"success":false,"data":{"shortages":[{"product_id":1,"product_name":"TMT Bar 10mm","requested":"500.000","available":"180.000"}]},"message":"Insufficient stock for stock transfer"}
```

If approval finds a shortage, the transfer and approval remain pending and no stock movements are written. The assigned manager can subsequently reject the request with a comment; the requester receives a rejection notification. Successful approvals commit balance updates, transfer ledger movements, the approval decision, and notifications together.

## Sales orders

`sales_officer` and `manager` can create, confirm, and cancel orders. `sales_officer`, `manager`, and `admin` can read orders. A sales officer can see only orders they created; managers/admins can read all, or use `mine=true`. Item prices are read from products when the draft is created. Quantities and money are decimal strings.

### `POST /sales-orders`

- **Roles:** `sales_officer`, `manager`.
- **Body:** `customer_id` integer, `warehouse_id` integer, `items` non-empty array of `{ product_id: integer, quantity: decimal string }`; optional `note` string. Product IDs must be unique within the order. The client cannot provide prices or totals.
- **Success:** `201`; errors: `400`, `401`, `403`, `404`.

Request:

```json
{"customer_id":7,"warehouse_id":1,"items":[{"product_id":2,"quantity":"2.000"}],"note":"API documentation example order"}
```

Response:

```json
{"success":true,"data":{"id":1,"order_no":"SO-000001","customer_id":7,"warehouse_id":1,"status":"draft","total_amount":"190000.00","note":"API documentation example order","created_by":5,"created_at":"2026-11-28T05:30:48.123Z","confirmed_at":null,"cancelled_at":null},"message":"Sales order created successfully"}
```

### `GET /sales-orders`

- **Roles:** `sales_officer`, `manager`, `admin`.
- **Query:** optional `status` (`draft`, `confirmed`, `cancelled`), `customer_id` positive integer, `mine` (`true` or `false`), `search` (case-insensitive substring of order number or customer name), `payment` (`unpaid`, `paid`, or `all`; defaults to `all`), `page`, `limit`. `unpaid` returns confirmed orders with an outstanding balance greater than zero; `paid` returns confirmed orders with no outstanding balance. Filters are applied before pagination, and `total` is the count after all filters. Sales officers only see their own orders.
- Each list item includes `total_amount`, `paid_amount`, and `outstanding_amount` as two-decimal strings. Payment totals aggregate all payments per order.
- **Body:** None.
- **Success:** `200`; errors: `400`, `401`, `403`.

```json
{"success":true,"data":{"items":[{"id":1,"order_no":"SO-000001","customer_id":7,"warehouse_id":1,"status":"draft","total_amount":"190000.00","note":"API documentation example order","created_by":5,"created_at":"2026-11-28T05:30:48.123Z","confirmed_at":null,"cancelled_at":null,"customer_name":"API Example Customer","warehouse_name":"Chattogram Main Warehouse","paid_amount":"0.00","outstanding_amount":"190000.00"}],"page":1,"limit":20,"total":1},"message":"Sales orders retrieved successfully"}
```

### `GET /sales-orders/:id`

- **Roles:** `sales_officer`, `manager`, `admin`.
- **Path:** `id` positive integer.
- **Body:** None.
- **Success:** `200`; errors: `400`, `401`, `403`, `404`.

```json
{"success":true,"data":{"id":1,"order_no":"SO-000001","customer_id":7,"warehouse_id":1,"status":"confirmed","total_amount":"190000.00","note":"API documentation example order","created_by":5,"created_at":"2026-11-28T05:30:48.123Z","confirmed_at":"2026-11-28T05:30:48.821Z","cancelled_at":null,"customer_name":"API Example Customer","warehouse_name":"Chattogram Main Warehouse","paid_amount":"50000.00","outstanding_amount":"140000.00","items":[{"id":1,"order_id":1,"product_id":2,"quantity":"2.000","unit_price":"95000.00","line_total":"190000.00","sku":"TMT-12","product_name":"TMT Bar 12mm","unit":"tonne"}],"payments":[{"id":1,"amount":"50000.00","method":"bank","reference":"DOC-RECEIPT-01","received_at":"2026-11-28T05:30:51.370Z","received_by":5}]},"message":"Sales order retrieved successfully"}
```

### `POST /sales-orders/:id/confirm`

- **Roles:** `sales_officer`, `manager`.
- **Path:** `id` positive integer.
- **Body:** Optional. Omit it or send `{}` to confirm without an initial payment. Optional `initial_payment` has a positive `amount` as either a decimal string (up to two decimal places) or a JSON number (up to two decimal places; converted to a decimal string), required `method` (`cash`, `bank`, or `mobile`), and optional `reference` string.
- **Success:** `200`; errors: `400`, `401`, `403`, `404`, `409` (insufficient stock, credit limit, initial payment above the order total, or non-draft order). Credit is checked against the order total less the initial payment. Confirmation, stock deduction, and initial payment are committed in one transaction.

Request:

```json
{"initial_payment":{"amount":"95000.00","method":"cash","reference":"CASH-001"}}
```

Response:

```json
{"success":true,"data":{"id":1,"order_no":"SO-000001","customer_id":7,"warehouse_id":1,"status":"confirmed","total_amount":"190000.00","note":"API documentation example order","created_by":5,"created_at":"2026-11-28T05:30:48.123Z","confirmed_at":"2026-11-28T05:30:48.821Z","cancelled_at":null,"paid_amount":"95000.00","outstanding_amount":"95000.00"},"message":"Sales order confirmed successfully"}
```

### `POST /sales-orders/:id/cancel`

- **Roles:** `sales_officer`, `manager`.
- **Path:** `id` positive integer.
- **Body:** Empty; no fields are required.
- **Success:** `200`; errors: `400`, `401`, `403`, `404`, `409` (already cancelled or a confirmed order has payments).

```json
{"success":true,"data":{"id":2,"order_no":"SO-000002","customer_id":7,"warehouse_id":1,"status":"cancelled","total_amount":"95000.00","note":null,"created_by":5,"created_at":"2026-11-28T05:30:49.510Z","confirmed_at":"2026-11-28T05:30:49.935Z","cancelled_at":"2026-11-28T05:30:50.625Z"},"message":"Sales order cancelled successfully"}
```

## Payments and customer ledger

`sales_officer` and `manager` can record payments and receipts. `sales_officer`, `manager`, and `admin` can read payments. Sales officers see payments for their own orders.

### `POST /sales-orders/:id/payments`

- **Roles:** `sales_officer`, `manager`.
- **Path:** `id` positive integer.
- **Body:** `amount` positive decimal string required; `method` is `cash`, `bank`, or `mobile` (defaults to `cash`); optional `reference` string and optional `request_id` UUID.
- When `request_id` is supplied, repeating the same request as the same user returns the original response without writing another payment. Reusing it for another operation or with a different order, amount, method, or reference returns `409` (`request_id already used for a different request`). A failed request rolls back its key, so it can be corrected and retried with that UUID. Keys are scoped by user.
- **Success:** `201`; errors: `400`, `401`, `403`, `404`, `409` (order not confirmed or amount exceeds outstanding).

Request:

```json
{"amount":"50000.00","method":"bank","reference":"DOC-RECEIPT-01","request_id":"6d43b174-14ca-4b14-b36c-adf6b9b81ec0"}
```

Response:

```json
{"success":true,"data":{"id":1,"order_id":1,"customer_id":7,"amount":"50000.00","method":"bank","reference":"DOC-RECEIPT-01","received_by":5,"received_at":"2026-11-28T05:30:51.370Z","paid_amount":"50000.00","outstanding_amount":"140000.00"},"message":"Payment recorded successfully"}
```

### `GET /payments`

- **Roles:** `sales_officer`, `manager`, `admin`.
- **Query:** optional `customer_id` integer, `order_id` integer, `from` and `to` ISO dates (inclusive), `page`, `limit`.
- **Body:** None.
- **Success:** `200`; errors: `400`, `401`, `403`.

```json
{"success":true,"data":{"items":[{"id":1,"order_id":1,"customer_id":7,"amount":"50000.00","method":"bank","reference":"DOC-RECEIPT-01","received_by":5,"received_at":"2026-11-28T05:30:51.370Z","customer_name":"API Example Customer","order_no":"SO-000001","received_by_name":"Demo Sales Officer"}],"page":1,"limit":20,"total":1},"message":"Payments retrieved successfully"}
```

### `GET /customers/:id/ledger`

- **Roles:** `sales_officer`, `manager`, `admin`.
- **Path:** `id` positive integer.
- **Query:** `page` integer and `limit` integer.
- **Body:** None. Order debits and payment credits are returned newest-first; each `balance` is computed in chronological order.
- **Success:** `200`; errors: `400`, `401`, `403`, `404`.

```json
{"success":true,"data":{"items":[{"occurred_at":"2026-11-28T05:30:51.370Z","event_type":"payment","event_id":1,"reference":"DOC-RECEIPT-01","amount":"50000.00","balance":"140000.00"},{"occurred_at":"2026-11-28T05:30:48.123Z","event_type":"order","event_id":1,"reference":"SO-000001","amount":"190000.00","balance":"190000.00"}],"page":1,"limit":20,"total":2},"message":"Customer ledger retrieved successfully"}
```

Receipt payment entries also include nullable `receipt_no`; order entries and payments recorded through the single-order endpoint have `receipt_no: null`.

### `GET /customers/:id/open-orders`

- **Roles:** `sales_officer`, `manager`, `admin`. Sales officers see only orders they created.
- **Path:** `id` positive integer.
- **Success:** `200`; errors: `400`, `401`, `403`, `404`.
- Only confirmed orders with a positive outstanding balance are returned, ordered by `confirmed_at` then `id` ascending. Amounts are decimal strings.

```json
{"success":true,"data":{"items":[{"id":41,"order_no":"SO-000041","confirmed_at":"2026-11-30T10:00:00.000Z","total_amount":"95000.00","paid_amount":"0.00","outstanding_amount":"95000.00"}],"total_outstanding":"95000.00"},"message":"Open orders retrieved successfully"}
```

### `POST /customers/:id/receipts`

- **Roles:** `sales_officer`, `manager`. Sales officers allocate only across orders they created.
- **Path:** `id` positive integer.
- **Body:** `amount` positive decimal string matching `^\\d{1,12}(\\.\\d{1,2})?$` (JSON numbers are rejected), `method` (`cash`, `bank`, or `mobile`), optional `reference` string up to 100 characters, optional `note` string up to 500 characters, and optional `request_id` UUID.
- When `request_id` is supplied, repeating the same request as the same user returns the original response without creating another receipt or payment. Reusing it for another operation or with a different customer, amount, method, or reference returns `409` (`request_id already used for a different request`). A failed request rolls back its key, so it can be corrected and retried with that UUID. Keys are scoped by user.
- The receipt is applied oldest-first to confirmed open orders in one transaction. If it exceeds the visible open balance, no receipt or payment rows are written.
- **Success:** `201`; errors: `400`, `401`, `403`, `404`, `409` (`open_balance` and `requested` returned in `data`).

Request:

```json
{"amount":"142500.00","method":"bank","reference":"RCPT-2026-001","note":"November collection","request_id":"b3dcc183-7250-448e-8d5f-b1dca85d2d34"}
```

Response:

```json
{"success":true,"data":{"receipt":{"id":8,"receipt_no":"RC-000008","customer_id":7,"amount":"142500.00","method":"bank","reference":"RCPT-2026-001","created_at":"2026-11-30T10:05:00.000Z"},"allocations":[{"order_id":41,"order_no":"SO-000041","applied":"95000.00","order_paid_after":"95000.00","order_outstanding_after":"0.00"},{"order_id":42,"order_no":"SO-000042","applied":"47500.00","order_paid_after":"47500.00","order_outstanding_after":"47500.00"}],"customer_outstanding_after":"47500.00"},"message":"Receipt recorded successfully"}
```

## Leave (legacy)

These routes are retained as legacy functionality. They use the shared approvals and notifications system; the active sales and inventory workflows do not depend on leave requests.

### `POST /leave`

- **Roles:** Any authenticated user.
- **Body:** `type` enum (`annual`, `sick`, `casual`, `unpaid`), `from_date` and `to_date` ISO dates (`to_date` must not precede `from_date`), and `reason` string (1–2000 characters).
- **Success:** `201`; errors: `400`, `401`, `409` (overlapping request).

### `GET /leave/mine`

- **Roles:** Any authenticated user.
- **Query/body:** None.
- **Success:** `200` with the caller's leave requests; errors: `401`.

### `POST /leave/:id/cancel`

- **Roles:** Authenticated requester only.
- **Path:** `id` positive integer. No request body.
- **Success:** `200`; errors: `400`, `401`, `403`, `404`, `409` (request is not pending).

## Notifications

All notification routes require authentication and operate only on the caller's notifications.

### `GET /notifications`

- **Query:** `page` integer, `limit` integer.
- **Body:** None.
- **Success:** `200`; errors: `400`, `401`.

```json
{"success":true,"data":{"items":[{"id":2,"title":"Leave request approved","body":"Your leave request was approved.","is_read":false,"created_at":"2026-11-28T13:30:58.804Z"}],"page":1,"limit":20,"total":1},"message":"Notifications retrieved successfully"}
```

Approval notification titles identify the request type. Captured examples include `Leave request approval requested`, `Leave request approved`, `Stock transfer approval requested`, and `Stock transfer approved`; a rejected transfer uses `Stock transfer rejected`.

Captured approval notification items:

```json
{"id":1,"title":"Leave request approval requested","body":"A leave request requires your decision.","is_read":false,"created_at":"2026-11-28T13:30:57.524Z"}
```

```json
{"id":3,"title":"Stock transfer approval requested","body":"A stock transfer request requires your decision.","is_read":false,"created_at":"2026-11-28T13:31:13.163Z"}
```

```json
{"id":4,"title":"Stock transfer approved","body":"Your stock transfer request was approved.","is_read":false,"created_at":"2026-11-28T13:31:14.444Z"}
```

### `GET /notifications/unread-count`

- **Query/body:** None.
- **Success:** `200`; errors: `401`.

```json
{"success":true,"data":{"count":2},"message":"Unread count retrieved successfully"}
```

### `PATCH /notifications/:id/read`

- **Path:** `id` positive integer.
- **Body:** Empty; no fields are required.
- **Success:** `200`; errors: `400`, `401`, `403` (notification belongs to another user), `404`.

```json
{"success":true,"data":{"id":2,"title":"Leave request approved","body":"Your leave request was approved.","is_read":true,"created_at":"2026-11-28T13:30:58.804Z"},"message":"Notification marked as read"}
```

### `POST /notifications/read-all`

- **Query/body:** None.
- **Success:** `200`; errors: `401`.

```json
{"success":true,"data":{"updated":1},"message":"Notifications marked as read"}
```

## Approvals

Approval lists are scoped to the authenticated user. Any authenticated user can list their pending approvals/history. For detail, the user must be the requester/approver, or have role `admin`/`hr_officer`. Decisions are allowed to the assigned approver or `admin`.

### `GET /approvals/pending`

- **Query/body:** None.
- **Success:** `200`; errors: `401`.

```json
{"success":true,"data":[{"id":1,"type":"leave","reference_id":1,"requester_id":2,"approver_id":1,"status":"pending","comment":null,"created_at":"2026-11-28T05:30:52.610Z","decided_at":null,"requester_name":"Demo Employee","description":"annual leave, 2030-06-10 to 2030-06-11: API documentation approval example"}],"message":"Pending approvals retrieved successfully"}
```

### `GET /approvals/history`

- **Query/body:** None.
- **Success:** `200`; errors: `401`.

```json
{"success":true,"data":[{"id":1,"type":"leave","reference_id":1,"requester_id":2,"approver_id":1,"status":"approved","comment":"Approved for the requested dates.","created_at":"2026-11-28T05:30:52.610Z","decided_at":"2026-11-28T05:30:53.674Z","requester_name":"Demo Employee"}],"message":"Approval history retrieved successfully"}
```

### `GET /approvals/:id`

- **Path:** `id` positive integer.
- **Body:** None.
- **Success:** `200`; errors: `400`, `401`, `403`, `404`.

```json
{"success":true,"data":{"id":1,"type":"leave","reference_id":1,"requester_id":2,"approver_id":1,"status":"pending","comment":null,"created_at":"2026-11-28T05:30:52.610Z","decided_at":null,"requester_name":"Demo Employee","approver_name":"Demo Manager","description":"annual leave, 2030-06-10 to 2030-06-11: API documentation approval example","history":[{"id":1,"actor_id":2,"actor_name":"Demo Employee","action":"submitted","comment":null,"created_at":"2026-11-28T05:30:52.610Z"}]},"message":"Approval retrieved successfully"}
```

### `POST /approvals/:id/decision`

- **Path:** `id` positive integer.
- **Body:** `decision` required enum `approved` or `rejected`; optional `comment` string up to 2000 characters. Rejecting requires a non-empty comment.
- **Success:** `200`; errors: `400`, `401`, `403`, `404`, `409` (already decided, self-decision, or insufficient stock for an approved transfer; an insufficient-stock decision remains pending).

Request:

```json
{"decision":"approved","comment":"Approved for the requested dates."}
```

Response:

```json
{"success":true,"data":{"id":1,"type":"leave","reference_id":1,"requester_id":2,"approver_id":1,"status":"approved","comment":"Approved for the requested dates.","created_at":"2026-11-28T05:30:52.610Z","decided_at":"2026-11-28T05:30:53.674Z"},"message":"Request approved successfully"}
```

## OpenAPI JSON

When `ENABLE_API_DOCS=true`, `GET /api-docs.json` returns the generated OpenAPI 3.0 document used by `/api-docs`. Both documentation routes are disabled by default. The JSON route has no query parameters or request body.
