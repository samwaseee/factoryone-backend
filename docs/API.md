# FactoryOne Mobile API

Base path: `/api/v1`. Send JSON bodies with `Content-Type: application/json`. Authenticated routes use `Authorization: Bearer <token>` from `POST /auth/login`.

The examples below were captured from this app running against `DATABASE_URL_TEST` on 2026-11-28. Their IDs, values, timestamps, and messages are actual responses. The login token is redacted; its type and surrounding response are unchanged. All successful API responses use `{ "success": true, "data": ..., "message": "..." }`.

## Data types

- IDs are JSON integers, except stock movement `id`, which is a JSON string because it is a PostgreSQL `BIGSERIAL`.
- Money uses `NUMERIC(14,2)` and is sent and returned as a decimal **string**, such as `"95000.00"`.
- Stock and order quantities use `NUMERIC(14,3)` and are sent and returned as decimal **strings**, such as `"2.000"`.
- Timestamps are ISO-8601 strings. Optional database values can be `null`.
- Paginated list routes default to `page=1` and `limit=20`; limit is clamped to 1–100.

## Errors

All errors have this envelope. `data` is `null` unless an operation supplies conflict details.

```json
{"success":false,"data":null,"message":"Forbidden"}
```

Observed examples from the test database:

```json
{"success":false,"data":null,"message":"Invalid body"}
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

## Authentication

### `POST /auth/login`

- **Roles:** Public.
- **Query:** None.
- **Body:** `email` string (email address), `password` string.
- **Success:** `200`; errors: `400`, `401`.

```json
{"success":true,"data":{"token":"<redacted captured test JWT>","user":{"id":5,"name":"Demo Sales Officer","email":"sales_officer@factoryone.com","role":"sales_officer","is_active":true,"phone":null,"designation":null,"department_id":2,"manager_id":null}},"message":"Login successful"}
```

### `GET /auth/me`

- **Roles:** Any authenticated role.
- **Query/body:** None.
- **Success:** `200`; errors: `401`, `404`.

```json
{"success":true,"data":{"id":5,"name":"Demo Sales Officer","email":"sales_officer@factoryone.com","role":"sales_officer","is_active":true,"phone":null,"designation":null,"department_id":2,"manager_id":null,"department_name":"Logistics","manager_name":null},"message":"Profile retrieved successfully"}
```

### `GET /auth/demo-accounts`

- **Roles:** Public; the route returns `404` when `ENABLE_DEMO_ACCOUNTS` is not `true`.
- **Query/body:** None.
- **Success:** `200`; errors: `404` when disabled.

```json
{"success":true,"data":[{"email":"admin@factoryone.com","name":"Demo Admin","role":"admin"},{"email":"manager@factoryone.com","name":"Demo Manager","role":"manager"},{"email":"sales_officer@factoryone.com","name":"Demo Sales Officer","role":"sales_officer"},{"email":"warehouse_officer@factoryone.com","name":"Demo Warehouse Officer","role":"warehouse_officer"}],"message":"Demo accounts retrieved successfully"}
```

## Customers

Customer reads and writes are available to `sales_officer`, `manager`, and `admin`. Customer credit values are decimal strings.

### `GET /customers`

- **Query:** `page` integer, `limit` integer, `search` string (matches customer name; all optional).
- **Body:** None.
- **Success:** `200`; errors: `400`, `401`, `403`.

```json
{"success":true,"data":{"items":[{"id":7,"name":"API Example Customer","phone":"+8801711112222","address":"Agrabad, Chattogram","credit_limit":"10000000.00","is_active":true,"created_by":5,"created_at":"2026-11-28T05:30:46.878Z"}],"page":1,"limit":20,"total":1},"message":"Customers retrieved successfully"}
```

### `POST /customers`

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

- **Path:** `id` positive integer.
- **Body:** None.
- **Success:** `200`; errors: `400`, `401`, `403`, `404`.
- `total_ordered`, `total_paid`, and `outstanding` are SQL-computed decimal strings.

```json
{"success":true,"data":{"id":7,"name":"API Example Customer","phone":"+8801711112233","address":"Agrabad, Chattogram","credit_limit":"10000000.00","is_active":true,"created_by":5,"created_at":"2026-11-28T05:30:46.878Z","total_ordered":"190000.00","total_paid":"50000.00","outstanding":"140000.00"},"message":"Customer retrieved successfully"}
```

### `PATCH /customers/:id`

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

`warehouse_officer`, `manager`, and `admin` can read stock; `warehouse_officer` and `admin` can receive stock. Quantities are decimal strings in tonnes (or the product's configured unit).

### `GET /stock`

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

- **Query:** optional `warehouse_id` and `product_id` positive integers; `page` and `limit` integers. Results are newest first.
- **Body:** None.
- **Success:** `200`; errors: `400`, `401`, `403`.

```json
{"success":true,"data":{"items":[{"id":"2","warehouse_id":1,"product_id":2,"movement_type":"stock_in","quantity_change":"240.000","balance_after":"240.000","reference_type":null,"reference_id":null,"note":"Opening stock","created_by":4,"created_at":"2026-11-28T05:30:42.325Z","warehouse_name":"Chattogram Main Warehouse","sku":"TMT-12","product_name":"TMT Bar 12mm","unit":"tonne"}],"page":1,"limit":20,"total":1},"message":"Stock movements retrieved successfully"}
```

### `POST /stock/in`

- **Roles:** `warehouse_officer`, `admin`.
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

## Sales orders

`sales_officer`, `manager`, and `admin` can create, read, confirm, and cancel orders. A sales officer can see only orders they created; managers/admins can read all, or use `mine=true`. Item prices are read from products when the draft is created. Quantities and money are decimal strings.

### `POST /sales-orders`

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

- **Query:** optional `status` (`draft`, `confirmed`, `cancelled`), `customer_id` positive integer, `mine` (`true` or `false`), `page`, `limit`.
- **Body:** None.
- **Success:** `200`; errors: `400`, `401`, `403`.

```json
{"success":true,"data":{"items":[{"id":1,"order_no":"SO-000001","customer_id":7,"warehouse_id":1,"status":"draft","total_amount":"190000.00","note":"API documentation example order","created_by":5,"created_at":"2026-11-28T05:30:48.123Z","confirmed_at":null,"cancelled_at":null,"customer_name":"API Example Customer","warehouse_name":"Chattogram Main Warehouse"}],"page":1,"limit":20,"total":1},"message":"Sales orders retrieved successfully"}
```

### `GET /sales-orders/:id`

- **Path:** `id` positive integer.
- **Body:** None.
- **Success:** `200`; errors: `400`, `401`, `403`, `404`.

```json
{"success":true,"data":{"id":1,"order_no":"SO-000001","customer_id":7,"warehouse_id":1,"status":"confirmed","total_amount":"190000.00","note":"API documentation example order","created_by":5,"created_at":"2026-11-28T05:30:48.123Z","confirmed_at":"2026-11-28T05:30:48.821Z","cancelled_at":null,"customer_name":"API Example Customer","warehouse_name":"Chattogram Main Warehouse","paid_amount":"50000.00","outstanding_amount":"140000.00","items":[{"id":1,"order_id":1,"product_id":2,"quantity":"2.000","unit_price":"95000.00","line_total":"190000.00","sku":"TMT-12","product_name":"TMT Bar 12mm","unit":"tonne"}],"payments":[{"id":1,"amount":"50000.00","method":"bank","reference":"DOC-RECEIPT-01","received_at":"2026-11-28T05:30:51.370Z","received_by":5}]},"message":"Sales order retrieved successfully"}
```

### `POST /sales-orders/:id/confirm`

- **Path:** `id` positive integer.
- **Body:** Empty; no fields are required.
- **Success:** `200`; errors: `400`, `401`, `403`, `404`, `409` (insufficient stock, credit limit, or non-draft order).

```json
{"success":true,"data":{"id":1,"order_no":"SO-000001","customer_id":7,"warehouse_id":1,"status":"confirmed","total_amount":"190000.00","note":"API documentation example order","created_by":5,"created_at":"2026-11-28T05:30:48.123Z","confirmed_at":"2026-11-28T05:30:48.821Z","cancelled_at":null},"message":"Sales order confirmed successfully"}
```

### `POST /sales-orders/:id/cancel`

- **Path:** `id` positive integer.
- **Body:** Empty; no fields are required.
- **Success:** `200`; errors: `400`, `401`, `403`, `404`, `409` (already cancelled or a confirmed order has payments).

```json
{"success":true,"data":{"id":2,"order_no":"SO-000002","customer_id":7,"warehouse_id":1,"status":"cancelled","total_amount":"95000.00","note":null,"created_by":5,"created_at":"2026-11-28T05:30:49.510Z","confirmed_at":"2026-11-28T05:30:49.935Z","cancelled_at":"2026-11-28T05:30:50.625Z"},"message":"Sales order cancelled successfully"}
```

## Payments and customer ledger

`sales_officer`, `manager`, and `admin` can manage/read payments. Sales officers see payments for their own orders.

### `POST /sales-orders/:id/payments`

- **Path:** `id` positive integer.
- **Body:** `amount` positive decimal string required; `method` is `cash`, `bank`, or `mobile` (defaults to `cash`); optional `reference` string.
- **Success:** `201`; errors: `400`, `401`, `403`, `404`, `409` (order not confirmed or amount exceeds outstanding).

Request:

```json
{"amount":"50000.00","method":"bank","reference":"DOC-RECEIPT-01"}
```

Response:

```json
{"success":true,"data":{"id":1,"order_id":1,"customer_id":7,"amount":"50000.00","method":"bank","reference":"DOC-RECEIPT-01","received_by":5,"received_at":"2026-11-28T05:30:51.370Z","paid_amount":"50000.00","outstanding_amount":"140000.00"},"message":"Payment recorded successfully"}
```

### `GET /payments`

- **Query:** optional `customer_id` integer, `order_id` integer, `from` and `to` ISO dates (inclusive), `page`, `limit`.
- **Body:** None.
- **Success:** `200`; errors: `400`, `401`, `403`.

```json
{"success":true,"data":{"items":[{"id":1,"order_id":1,"customer_id":7,"amount":"50000.00","method":"bank","reference":"DOC-RECEIPT-01","received_by":5,"received_at":"2026-11-28T05:30:51.370Z","customer_name":"API Example Customer","order_no":"SO-000001","received_by_name":"Demo Sales Officer"}],"page":1,"limit":20,"total":1},"message":"Payments retrieved successfully"}
```

### `GET /customers/:id/ledger`

- **Path:** `id` positive integer.
- **Query:** `page` integer and `limit` integer.
- **Body:** None. Order debits and payment credits are returned newest-first; each `balance` is computed in chronological order.
- **Success:** `200`; errors: `400`, `401`, `403`, `404`.

```json
{"success":true,"data":{"items":[{"occurred_at":"2026-11-28T05:30:51.370Z","event_type":"payment","event_id":1,"reference":"DOC-RECEIPT-01","amount":"50000.00","balance":"140000.00"},{"occurred_at":"2026-11-28T05:30:48.123Z","event_type":"order","event_id":1,"reference":"SO-000001","amount":"190000.00","balance":"190000.00"}],"page":1,"limit":20,"total":2},"message":"Customer ledger retrieved successfully"}
```

## Notifications

All notification routes require authentication and operate only on the caller's notifications.

### `GET /notifications`

- **Query:** `page` integer, `limit` integer.
- **Body:** None.
- **Success:** `200`; errors: `400`, `401`.

```json
{"success":true,"data":{"items":[{"id":3,"title":"Approval requested","body":"A leave request requires your decision.","is_read":false,"created_at":"2026-11-28T05:30:54.259Z"},{"id":1,"title":"Approval requested","body":"A leave request requires your decision.","is_read":false,"created_at":"2026-11-28T05:30:52.610Z"}],"page":1,"limit":20,"total":2},"message":"Notifications retrieved successfully"}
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
{"success":true,"data":{"id":3,"title":"Approval requested","body":"A leave request requires your decision.","is_read":true,"created_at":"2026-11-28T05:30:54.259Z"},"message":"Notification marked as read"}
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
- **Success:** `200`; errors: `400`, `401`, `403`, `404`, `409`.

Request:

```json
{"decision":"approved","comment":"Approved for the requested dates."}
```

Response:

```json
{"success":true,"data":{"id":1,"type":"leave","reference_id":1,"requester_id":2,"approver_id":1,"status":"approved","comment":"Approved for the requested dates.","created_at":"2026-11-28T05:30:52.610Z","decided_at":"2026-11-28T05:30:53.674Z"},"message":"Request approved successfully"}
```

## OpenAPI JSON

`GET /api-docs.json` returns the generated OpenAPI 3.0 document used by the Swagger UI at `/api-docs`. It is public and has no query parameters or request body. It was verified with a real `200` response from the test app.
