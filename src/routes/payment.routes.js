const express = require('express');
const { z } = require('zod');
const authenticate = require('../middleware/authenticate');
const authorize = require('../middleware/authorize');
const asyncHandler = require('../utils/asyncHandler');
const validate = require('../utils/validate');
const { paginationSchema, parsePagination } = require('../utils/pagination');
const controller = require('../controllers/payment.controller');

const router = express.Router();
const idSchema = z.object({ id: z.coerce.number().int().positive() });
const amountSchema = z.string().regex(/^\d{1,12}(\.\d{1,2})?$/)
  .refine((value) => !/^0+(\.0+)?$/.test(value), 'amount must be greater than zero');
const requestIdSchema = z.string().uuid();
const createSchema = z.object({ amount: amountSchema, method: z.enum(['cash', 'bank', 'mobile']).default('cash'), reference: z.string().trim().max(100).optional(), request_id: requestIdSchema.optional() });
const receiptSchema = z.object({
  amount: amountSchema,
  method: z.enum(['cash', 'bank', 'mobile']),
  reference: z.string().trim().max(100).optional(),
  note: z.string().trim().max(500).optional(),
  request_id: requestIdSchema.optional(),
});
const listSchema = paginationSchema.extend({
  customer_id: z.coerce.number().int().positive().optional(), order_id: z.coerce.number().int().positive().optional(),
  from: z.iso.date().optional(), to: z.iso.date().optional(),
}).refine((value) => !value.from || !value.to || value.from <= value.to, { path: ['to'], message: 'to must be on or after from' });
const ledgerQuerySchema = paginationSchema;
function validateId(req, res, next) {
  const parsed = idSchema.safeParse(req.params);
  if (!parsed.success) return next(Object.assign(new Error('Invalid id'), { status: 400 }));
  req.validated = parsed.data;
  return next();
}
function validatePaymentQuery(req, res, next) {
  const parsed = listSchema.safeParse(req.query);
  if (!parsed.success) return next(Object.assign(new Error('Invalid payment filters'), { status: 400 }));
  req.paymentFilters = {
    ...parsePagination(parsed.data), customerId: parsed.data.customer_id ?? null,
    orderId: parsed.data.order_id ?? null, from: parsed.data.from ?? null, to: parsed.data.to ?? null,
  };
  return next();
}
function validateLedgerQuery(req, res, next) {
  const parsed = ledgerQuerySchema.safeParse(req.query);
  if (!parsed.success) return next(Object.assign(new Error('Invalid ledger pagination'), { status: 400 }));
  req.pagination = parsePagination(parsed.data);
  return next();
}

/** @swagger
 * /api/v1/sales-orders/{id}/payments:
 *   post:
 *     summary: Record a payment against a confirmed order
 *     description: Available to sales_officer and manager. Admins have read-only sales access.
 *     tags: [Payments]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: integer } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [amount], properties: { amount: { type: string }, method: { type: string, enum: [cash, bank, mobile] }, reference: { type: string }, request_id: { type: string, format: uuid, description: Optional idempotency key; replays the original response for the same request } } }
 *     responses:
 *       201: { description: Payment recorded with updated totals }
 *       400: { description: Invalid payment }
 *       403: { description: Forbidden }
 *       404: { description: Sales order not found }
 *       409: { description: Payment exceeds outstanding amount, order is not confirmed, or request_id was used for a different request }
 */
router.post('/sales-orders/:id/payments', authenticate, authorize('sales_officer', 'manager'), validateId, validate(createSchema), asyncHandler(controller.create));

/** @swagger
 * /api/v1/customers/{id}/open-orders:
 *   get:
 *     summary: List the caller-visible confirmed orders with an outstanding balance
 *     description: Available to sales_officer, manager, and admin. Sales officers see only orders they created.
 *     tags: [Payments]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: integer, minimum: 1 } }]
 *     responses:
 *       200: { description: Open orders retrieved with total outstanding }
 *       401: { description: Authentication required }
 *       403: { description: Forbidden }
 *       404: { description: Customer not found }
 */
router.get('/customers/:id/open-orders', authenticate, authorize('sales_officer', 'manager', 'admin'), validateId, asyncHandler(controller.openOrders));

/** @swagger
 * /api/v1/customers/{id}/receipts:
 *   post:
 *     summary: Record a customer receipt and allocate it oldest-first across open orders
 *     description: Available to sales_officer and manager. Admins have read-only sales access.
 *     tags: [Payments]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: integer, minimum: 1 } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [amount, method]
 *             properties:
 *               amount: { type: string, pattern: '^\\d{1,12}(\\.\\d{1,2})?$' }
 *               method: { type: string, enum: [cash, bank, mobile] }
 *               reference: { type: string, maxLength: 100 }
 *               note: { type: string, maxLength: 500 }
 *               request_id: { type: string, format: uuid, description: Optional idempotency key; replays the original response for the same request }
 *     responses:
 *       201: { description: Receipt recorded and allocated }
 *       400: { description: Invalid receipt body }
 *       401: { description: Authentication required }
 *       403: { description: Forbidden }
 *       404: { description: Customer not found }
 *       409: { description: Receipt exceeds open balance; data includes open_balance and requested. Also returned when request_id was used for a different request }
 */
router.post('/customers/:id/receipts', authenticate, authorize('sales_officer', 'manager'), validateId, validate(receiptSchema), asyncHandler(controller.createReceipt));

/** @swagger
 * /api/v1/payments:
 *   get:
 *     summary: List payments with optional customer, order, and date filters
 *     description: Available to sales_officer, manager, and admin. Sales officers see only payments for their own orders.
 *     tags: [Payments]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: query, name: customer_id, schema: { type: integer } }, { in: query, name: order_id, schema: { type: integer } }, { in: query, name: from, schema: { type: string, format: date } }, { in: query, name: to, schema: { type: string, format: date } }, { in: query, name: page, schema: { type: integer, default: 1 } }, { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }]
 *     responses:
 *       200: { description: Payments retrieved }
 *       403: { description: Forbidden }
 */
router.get('/payments', authenticate, authorize('sales_officer', 'manager', 'admin'), validatePaymentQuery, asyncHandler(controller.list));

/** @swagger
 * /api/v1/customers/{id}/ledger:
 *   get:
 *     summary: Get a customer's orders and payments with running balance
 *     description: Available to sales_officer, manager, and admin. Sales officers see only their own orders.
 *     tags: [Payments]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: integer } }, { in: query, name: page, schema: { type: integer, default: 1 } }, { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }]
 *     responses:
 *       200: { description: Customer ledger retrieved }
 *       403: { description: Forbidden }
 *       404: { description: Customer not found }
 */
router.get('/customers/:id/ledger', authenticate, authorize('sales_officer', 'manager', 'admin'), validateId, validateLedgerQuery, asyncHandler(controller.customerLedger));

module.exports = router;
