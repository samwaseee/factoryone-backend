const express = require('express');
const { z } = require('zod');
const authenticate = require('../middleware/authenticate');
const authorize = require('../middleware/authorize');
const asyncHandler = require('../utils/asyncHandler');
const validate = require('../utils/validate');
const { paginationSchema, parsePagination } = require('../utils/pagination');
const controller = require('../controllers/salesOrder.controller');

const router = express.Router();
const idSchema = z.object({ id: z.coerce.number().int().positive() });
const quantity = z.string().regex(/^\d{1,11}(\.\d{1,3})?$/).refine((v) => !/^0+(\.0+)?$/.test(v), 'quantity must be positive');
const initialPaymentSchema = z.object({
  amount: z.union([
    z.string().regex(/^\d{1,12}(\.\d{1,2})?$/).refine((value) => Number(value) > 0, 'amount must be greater than zero'),
    z.number().finite().positive().max(999999999999.99)
      .refine((value) => Number(value.toFixed(2)) === value, 'amount must have at most two decimal places')
      .transform((value) => value.toFixed(2)),
  ]),
  method: z.enum(['cash', 'bank', 'mobile']),
  reference: z.string().trim().max(100).optional(),
});
const confirmSchema = z.preprocess((body) => body ?? {}, z.object({ initial_payment: initialPaymentSchema.optional() }));
const createSchema = z.object({
  customer_id: z.coerce.number().int().positive(), warehouse_id: z.coerce.number().int().positive(),
  items: z.array(z.object({ product_id: z.coerce.number().int().positive(), quantity })).min(1).max(100)
    .refine((items) => new Set(items.map((item) => item.product_id)).size === items.length, 'products must be unique'),
  note: z.string().trim().max(2000).optional(),
});
const orderQuerySchema = paginationSchema.extend({
  status: z.enum(['draft', 'confirmed', 'cancelled']).optional(), customer_id: z.coerce.number().int().positive().optional(),
  mine: z.enum(['true', 'false']).optional(), search: z.string().trim().optional(),
  payment: z.enum(['unpaid', 'paid', 'all']).optional().default('all'),
});
function validateId(req, res, next) {
  const parsed = idSchema.safeParse(req.params);
  if (!parsed.success) return next(Object.assign(new Error('Invalid sales order id'), { status: 400 }));
  req.validated = parsed.data;
  return next();
}
function validateOrderQuery(req, res, next) {
  const parsed = orderQuerySchema.safeParse(req.query);
  if (!parsed.success) return next(Object.assign(new Error('Invalid sales order filters'), { status: 400 }));
  req.orderFilters = {
    ...parsePagination(parsed.data),
    status: parsed.data.status ?? null,
    customerId: parsed.data.customer_id ?? null,
    mine: parsed.data.mine === 'true',
    search: parsed.data.search,
    payment: parsed.data.payment,
  };
  return next();
}

/** @swagger
 * /api/v1/sales-orders:
 *   post:
 *     summary: Create a draft sales order using current product prices
 *     description: Available to sales_officer and manager. Admins have read-only sales access.
 *     tags: [Sales Orders]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [customer_id, warehouse_id, items], properties: { customer_id: { type: integer }, warehouse_id: { type: integer }, items: { type: array, items: { type: object, required: [product_id, quantity], properties: { product_id: { type: integer }, quantity: { type: string } } } }, note: { type: string } } }
 *     responses:
 *       201: { description: Draft created }
 *       400: { description: Invalid order }
 *       403: { description: Forbidden }
 */
router.post('/', authenticate, authorize('sales_officer', 'manager'), validate(createSchema), asyncHandler(controller.create));

/** @swagger
 * /api/v1/sales-orders:
 *   get:
 *     summary: List sales orders
 *     description: Available to sales_officer, manager, and admin. Sales officers see only their own orders.
 *     tags: [Sales Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: query, name: page, schema: { type: integer, default: 1 } }, { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }, { in: query, name: status, schema: { type: string, enum: [draft, confirmed, cancelled] } }, { in: query, name: customer_id, schema: { type: integer } }, { in: query, name: mine, schema: { type: boolean } }, { in: query, name: search, description: Matches order number or customer name (case-insensitive substring)., schema: { type: string } }, { in: query, name: payment, description: Filter confirmed orders by outstanding balance., schema: { type: string, enum: [unpaid, paid, all], default: all } }]
 *     responses:
 *       200: { description: Sales orders retrieved }
 *       403: { description: Forbidden }
 */
router.get('/', authenticate, authorize('sales_officer', 'manager', 'admin'), validateOrderQuery, asyncHandler(controller.list));

/** @swagger
 * /api/v1/sales-orders/{id}:
 *   get:
 *     summary: Get order items and payment totals
 *     description: Available to sales_officer, manager, and admin. Sales officers can view only their own orders.
 *     tags: [Sales Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: integer } }]
 *     responses:
 *       200: { description: Sales order retrieved }
 *       403: { description: Forbidden }
 *       404: { description: Sales order not found }
 */
router.get('/:id', authenticate, authorize('sales_officer', 'manager', 'admin'), validateId, asyncHandler(controller.detail));

/** @swagger
 * /api/v1/sales-orders/{id}/confirm:
 *   post:
 *     summary: Confirm an order and deduct stock
 *     description: Available to sales_officer and manager. Admins have read-only sales access.
 *     tags: [Sales Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: integer } }]
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema: { type: object, properties: { initial_payment: { type: object, required: [amount, method], properties: { amount: { oneOf: [{ type: string, pattern: '^\\d{1,12}(\\.\\d{1,2})?$' }, { type: number, exclusiveMinimum: 0, maximum: 999999999999.99 }] }, method: { type: string, enum: [cash, bank, mobile] }, reference: { type: string } } } } }
 *     responses:
 *       200: { description: Sales order confirmed with paid and outstanding totals }
 *       403: { description: Forbidden }
 *       404: { description: Sales order not found }
 *       409: { description: Insufficient stock, credit limit, initial payment exceeds order total, or non-draft order }
 */
router.post('/:id/confirm', authenticate, authorize('sales_officer', 'manager'), validateId, validate(confirmSchema), asyncHandler(controller.confirm));

/** @swagger
 * /api/v1/sales-orders/{id}/cancel:
 *   post:
 *     summary: Cancel a draft or unpaid confirmed order
 *     description: Available to sales_officer and manager. Admins have read-only sales access.
 *     tags: [Sales Orders]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: integer } }]
 *     responses:
 *       200: { description: Sales order cancelled }
 *       403: { description: Forbidden }
 *       404: { description: Sales order not found }
 *       409: { description: Order cannot be cancelled }
 */
router.post('/:id/cancel', authenticate, authorize('sales_officer', 'manager'), validateId, asyncHandler(controller.cancel));

module.exports = router;
