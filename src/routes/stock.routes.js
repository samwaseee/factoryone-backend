const express = require('express');
const { z } = require('zod');
const authenticate = require('../middleware/authenticate');
const authorize = require('../middleware/authorize');
const asyncHandler = require('../utils/asyncHandler');
const validate = require('../utils/validate');
const { paginationSchema, parsePagination } = require('../utils/pagination');
const controller = require('../controllers/stock.controller');

const router = express.Router();
const idParam = z.coerce.number().int().positive().optional();
const stockQuery = paginationSchema.extend({ warehouse_id: idParam, product_id: idParam });
const availabilityQuery = stockQuery.extend({ search: z.string().trim().max(150).optional() });
const quantity = z.string().regex(/^\d{1,11}(\.\d{1,3})?$/).refine((v) => !/^0+(\.0+)?$/.test(v), 'quantity must be greater than zero');
const stockInSchema = z.object({ warehouse_id: z.coerce.number().int().positive(), product_id: z.coerce.number().int().positive(), quantity, note: z.string().trim().max(2000).optional() });
const quantityChange = z.string().regex(/^[+-]?\d{1,11}(\.\d{1,3})?$/).refine((value) => Number(value) !== 0, 'quantity_change must be non-zero');
const adjustmentSchema = z.object({
  warehouse_id: z.coerce.number().int().positive(), product_id: z.coerce.number().int().positive(),
  quantity_change: quantityChange, reason: z.string().trim().min(3).max(2000),
});
function validateStockQuery(req, res, next) {
  const parsed = stockQuery.safeParse(req.query);
  if (!parsed.success) return next(Object.assign(new Error('Invalid stock filters'), { status: 400 }));
  req.stockFilters = { ...parsePagination(parsed.data), warehouseId: parsed.data.warehouse_id ?? null, productId: parsed.data.product_id ?? null };
  return next();
}
function validateAvailabilityQuery(req, res, next) {
  const parsed = availabilityQuery.safeParse(req.query);
  if (!parsed.success) return next(Object.assign(new Error('Invalid stock availability filters'), { status: 400 }));
  req.availabilityFilters = {
    ...parsePagination(parsed.data),
    warehouseId: parsed.data.warehouse_id ?? null,
    productId: parsed.data.product_id ?? null,
    search: parsed.data.search || null,
  };
  return next();
}

/** @swagger
 * /api/v1/stock:
 *   get:
 *     summary: List warehouse stock balances and low stock flags
 *     description: Available to warehouse_officer, manager, and admin.
 *     tags: [Stock]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: query, name: warehouse_id, schema: { type: integer } }, { in: query, name: product_id, schema: { type: integer } }, { in: query, name: page, schema: { type: integer, default: 1 } }, { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }]
 *     responses:
 *       200: { description: Stock balances retrieved }
 *       403: { description: Forbidden }
 */
router.get('/', authenticate, authorize('warehouse_officer', 'manager', 'admin'), validateStockQuery, asyncHandler(controller.list));

/** @swagger
 * /api/v1/stock/movements:
 *   get:
 *     summary: List stock ledger movements, newest first
 *     description: Available to warehouse_officer, manager, and admin.
 *     tags: [Stock]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: query, name: warehouse_id, schema: { type: integer } }, { in: query, name: product_id, schema: { type: integer } }, { in: query, name: page, schema: { type: integer, default: 1 } }, { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }]
 *     responses:
 *       200: { description: Stock movements retrieved }
 *       403: { description: Forbidden }
 */
router.get('/movements', authenticate, authorize('warehouse_officer', 'manager', 'admin'), validateStockQuery, asyncHandler(controller.movements));

/** @swagger
 * /api/v1/stock/availability:
 *   get:
 *     summary: List active products and their available stock by active warehouse
 *     description: Available to sales_officer, warehouse_officer, manager, and admin.
 *     tags: [Stock]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: warehouse_id, schema: { type: integer, minimum: 1 } }
 *       - { in: query, name: product_id, schema: { type: integer, minimum: 1 } }
 *       - { in: query, name: search, description: Search product name or SKU, schema: { type: string } }
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *     responses:
 *       200: { description: Availability retrieved; item fields are limited to warehouse/product identity, price, quantity, and status }
 *       400: { description: Invalid filters }
 *       401: { description: Authentication required }
 *       403: { description: Forbidden }
 */
router.get('/availability', authenticate, authorize('sales_officer', 'warehouse_officer', 'manager', 'admin'), validateAvailabilityQuery, asyncHandler(controller.availability));

/** @swagger
 * /api/v1/stock/in:
 *   post:
 *     summary: Receive stock into a warehouse
 *     description: Available only to warehouse_officer.
 *     tags: [Stock]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [warehouse_id, product_id, quantity], properties: { warehouse_id: { type: integer }, product_id: { type: integer }, quantity: { type: string }, note: { type: string } } }
 *     responses:
 *       201: { description: Stock received }
 *       400: { description: Invalid stock receipt }
 *       403: { description: Forbidden }
 *       409: { description: Inactive product or warehouse }
 */
router.post('/in', authenticate, authorize('warehouse_officer'), validate(stockInSchema), asyncHandler(controller.stockIn));

/** @swagger
 * /api/v1/stock/adjustments:
 *   post:
 *     summary: Adjust a warehouse stock balance with a reason and audit record
 *     description: Available only to warehouse_officer.
 *     tags: [Stock]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [warehouse_id, product_id, quantity_change, reason], properties: { warehouse_id: { type: integer, minimum: 1 }, product_id: { type: integer, minimum: 1 }, quantity_change: { type: string, description: Signed non-zero decimal quantity with up to three fractional digits }, reason: { type: string, minLength: 3 } } }
 *     responses:
 *       201: { description: Stock adjustment recorded }
 *       400: { description: Invalid adjustment }
 *       401: { description: Authentication required }
 *       403: { description: Forbidden }
 *       404: { description: Product or warehouse not found }
 *       409: { description: Inactive product or warehouse, or adjustment would make stock negative }
 */
router.post('/adjustments', authenticate, authorize('warehouse_officer'), validate(adjustmentSchema), asyncHandler(controller.adjustment));

module.exports = router;
