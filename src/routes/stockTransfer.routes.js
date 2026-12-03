const express = require('express');
const { z } = require('zod');
const authenticate = require('../middleware/authenticate');
const authorize = require('../middleware/authorize');
const asyncHandler = require('../utils/asyncHandler');
const { paginationSchema, parsePagination } = require('../utils/pagination');
const controller = require('../controllers/stockTransfer.controller');

const router = express.Router();
const quantity = z.string().regex(/^\d{1,11}(\.\d{1,3})?$/).refine((value) => !/^0+(\.0+)?$/.test(value), 'quantity must be positive');
const createSchema = z.object({
  from_warehouse_id: z.coerce.number().int().positive(),
  to_warehouse_id: z.coerce.number().int().positive(),
  items: z.array(z.object({ product_id: z.coerce.number().int().positive(), quantity })).min(1).max(100)
    .refine((items) => new Set(items.map((item) => item.product_id)).size === items.length, 'products must be unique'),
  note: z.string().trim().max(2000).optional(),
});
const querySchema = paginationSchema.extend({
  status: z.enum(['pending', 'approved', 'rejected', 'cancelled']).optional(),
});
const idSchema = z.object({ id: z.coerce.number().int().positive() });

function validateBody(req, res, next) {
  const parsed = createSchema.safeParse(req.body);
  if (!parsed.success) return next(Object.assign(new Error('Invalid stock transfer'), { status: 400 }));
  req.body = parsed.data;
  return next();
}
function validateQuery(req, res, next) {
  const parsed = querySchema.safeParse(req.query);
  if (!parsed.success) return next(Object.assign(new Error('Invalid stock transfer filters'), { status: 400 }));
  req.transferFilters = {
    ...parsePagination(parsed.data),
    status: parsed.data.status ?? null,
  };
  return next();
}
function validateId(req, res, next) {
  const parsed = idSchema.safeParse(req.params);
  if (!parsed.success) return next(Object.assign(new Error('Invalid stock transfer id'), { status: 400 }));
  req.validated = parsed.data;
  return next();
}

/** @swagger
 * /api/v1/stock-transfers:
 *   post:
 *     summary: Submit a stock transfer for approval
 *     description: Available only to warehouse_officer.
 *     tags: [Stock Transfers]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [from_warehouse_id, to_warehouse_id, items]
 *             properties:
 *               from_warehouse_id: { type: integer }
 *               to_warehouse_id: { type: integer }
 *               items: { type: array, minItems: 1, items: { type: object, required: [product_id, quantity], properties: { product_id: { type: integer }, quantity: { type: string } } } }
 *               note: { type: string }
 *     responses:
 *       201: { description: Stock transfer submitted and sent for approval }
 *       400: { description: Invalid transfer request }
 *       403: { description: Forbidden }
 *       404: { description: Warehouse or product not found }
 *       409: { description: Inactive warehouse or product, or insufficient source stock with a shortages array }
 */
router.post('/', authenticate, authorize('warehouse_officer'), validateBody, asyncHandler(controller.create));

/** @swagger
 * /api/v1/stock-transfers:
 *   get:
 *     summary: List stock transfers
 *     description: Available to warehouse_officer, manager, and admin. Warehouse officers see only their own transfers.
 *     tags: [Stock Transfers]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: status, schema: { type: string, enum: [pending, approved, rejected, cancelled] } }
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *     responses:
 *       200: { description: Stock transfers retrieved; warehouse officers see only their own }
 *       403: { description: Forbidden }
 */
router.get('/', authenticate, authorize('warehouse_officer', 'manager', 'admin'), validateQuery, asyncHandler(controller.list));

/** @swagger
 * /api/v1/stock-transfers/{id}:
 *   get:
 *     summary: Get a stock transfer, its items, and approval history
 *     description: Available to warehouse_officer, manager, and admin. Warehouse officers can view only their own transfers.
 *     tags: [Stock Transfers]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: integer } }]
 *     responses:
 *       200: { description: Stock transfer retrieved }
 *       403: { description: Forbidden }
 *       404: { description: Stock transfer not found }
 */
router.get('/:id', authenticate, authorize('warehouse_officer', 'manager', 'admin'), validateId, asyncHandler(controller.detail));

/** @swagger
 * /api/v1/stock-transfers/{id}/cancel:
 *   post:
 *     summary: Cancel a pending stock transfer submitted by the caller
 *     tags: [Stock Transfers]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: integer } }]
 *     responses:
 *       200: { description: Stock transfer cancelled }
 *       403: { description: Only the requester can cancel this transfer }
 *       404: { description: Stock transfer not found }
 *       409: { description: Transfer is no longer pending }
 */
router.post('/:id/cancel', authenticate, validateId, asyncHandler(controller.cancel));

module.exports = router;
