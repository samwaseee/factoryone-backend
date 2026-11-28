const express = require('express');
const { z } = require('zod');
const authenticate = require('../middleware/authenticate');
const authorize = require('../middleware/authorize');
const asyncHandler = require('../utils/asyncHandler');
const validate = require('../utils/validate');
const { parsePagination } = require('../utils/pagination');
const controller = require('../controllers/payment.controller');

const router = express.Router();
const idSchema = z.object({ id: z.coerce.number().int().positive() });
const amountSchema = z.string().regex(/^\d{1,12}(\.\d{1,2})?$/)
  .refine((value) => !/^0+(\.0+)?$/.test(value), 'amount must be greater than zero');
const createSchema = z.object({ amount: amountSchema, method: z.enum(['cash', 'bank', 'mobile']).default('cash'), reference: z.string().trim().max(100).optional() });
const listSchema = z.object({
  page: z.coerce.number().int().positive().optional().default(1), limit: z.coerce.number().int().optional().default(20),
  customer_id: z.coerce.number().int().positive().optional(), order_id: z.coerce.number().int().positive().optional(),
  from: z.iso.date().optional(), to: z.iso.date().optional(),
}).refine((value) => !value.from || !value.to || value.from <= value.to, { path: ['to'], message: 'to must be on or after from' });
const ledgerQuerySchema = z.object({ page: z.coerce.number().int().positive().optional().default(1), limit: z.coerce.number().int().optional().default(20) });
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
 *     tags: [Payments]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: integer } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [amount], properties: { amount: { type: string }, method: { type: string, enum: [cash, bank, mobile] }, reference: { type: string } } }
 *     responses:
 *       201: { description: Payment recorded with updated totals }
 *       400: { description: Invalid payment }
 *       403: { description: Forbidden }
 *       404: { description: Sales order not found }
 *       409: { description: Payment exceeds outstanding amount }
 */
router.post('/sales-orders/:id/payments', authenticate, authorize('sales_officer', 'manager', 'admin'), validateId, validate(createSchema), asyncHandler(controller.create));

/** @swagger
 * /api/v1/payments:
 *   get:
 *     summary: List payments with optional customer, order, and date filters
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
