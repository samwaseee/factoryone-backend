const express = require('express');
const { z } = require('zod');
const authenticate = require('../middleware/authenticate');
const authorize = require('../middleware/authorize');
const asyncHandler = require('../utils/asyncHandler');
const validate = require('../utils/validate');
const { parsePagination } = require('../utils/pagination');
const controller = require('../controllers/masterData.controller');

const router = express.Router();
const idSchema = z.object({ id: z.coerce.number().int().positive() });
const nameQuerySchema = z.object({ page: z.coerce.number().int().positive().optional().default(1), limit: z.coerce.number().int().optional().default(20), search: z.string().trim().max(150).optional() });
const decimal = z.string().regex(/^\d{1,12}(\.\d{1,2})?$/);
const stockDecimal = z.string().regex(/^\d{1,11}(\.\d{1,3})?$/);
const customerSchema = z.object({ name: z.string().trim().min(1).max(150), phone: z.string().trim().max(30).optional(), address: z.string().trim().max(5000).optional(), credit_limit: decimal.optional() });
const customerUpdateSchema = customerSchema.partial().extend({ is_active: z.boolean().optional() })
  .refine((value) => Object.keys(value).length > 0, 'At least one field is required');
const productCreateSchema = z.object({ sku: z.string().trim().min(1).max(50), name: z.string().trim().min(1).max(150), unit: z.string().trim().min(1).max(20).default('tonne'), unit_price: decimal, reorder_level: stockDecimal.default('0') });
const productUpdateSchema = z.object({
  sku: z.string().trim().min(1).max(50).optional(),
  name: z.string().trim().min(1).max(150).optional(),
  unit: z.string().trim().min(1).max(20).optional(),
  unit_price: decimal.optional(),
  reorder_level: stockDecimal.optional(),
  is_active: z.boolean().optional(),
})
  .refine((value) => Object.keys(value).length > 0, 'At least one field is required');
const warehouseSchema = z.object({ name: z.string().trim().min(1).max(120), location: z.string().trim().max(200).optional() });
function validateId(req, res, next) {
  const parsed = idSchema.safeParse(req.params);
  if (!parsed.success) return next(Object.assign(new Error('Invalid id'), { status: 400 }));
  req.validated = parsed.data;
  return next();
}
function validateNameQuery(req, res, next) {
  const parsed = nameQuerySchema.safeParse(req.query);
  if (!parsed.success) return next(Object.assign(new Error('Invalid list filters'), { status: 400 }));
  req.masterFilters = { ...parsePagination(parsed.data), search: parsed.data.search || null };
  return next();
}

/** @swagger
 * /api/v1/customers:
 *   get:
 *     summary: List customers with optional name search
 *     tags: [Customers]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *       - { in: query, name: search, schema: { type: string } }
 *     responses:
 *       200: { description: Customers retrieved }
 *       403: { description: Forbidden }
 */
router.get('/customers', authenticate, authorize('sales_officer', 'manager', 'admin'), validateNameQuery, asyncHandler(controller.listCustomers));

/** @swagger
 * /api/v1/customers:
 *   post:
 *     summary: Create a customer
 *     tags: [Customers]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [name], properties: { name: { type: string }, phone: { type: string }, address: { type: string }, credit_limit: { type: string } } }
 *     responses:
 *       201: { description: Customer created }
 *       400: { description: Invalid customer }
 *       403: { description: Forbidden }
 */
router.post('/customers', authenticate, authorize('sales_officer', 'manager', 'admin'), validate(customerSchema), asyncHandler(controller.createCustomer));

/** @swagger
 * /api/v1/customers/{id}:
 *   get:
 *     summary: Get customer totals and details
 *     tags: [Customers]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: integer } }]
 *     responses:
 *       200: { description: Customer retrieved }
 *       403: { description: Forbidden }
 *       404: { description: Customer not found }
 */
router.get('/customers/:id', authenticate, authorize('sales_officer', 'manager', 'admin'), validateId, asyncHandler(controller.getCustomer));

/** @swagger
 * /api/v1/customers/{id}:
 *   patch:
 *     summary: Update customer details or credit limit
 *     tags: [Customers]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: integer } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, properties: { name: { type: string }, phone: { type: string }, address: { type: string }, credit_limit: { type: string }, is_active: { type: boolean } } }
 *     responses:
 *       200: { description: Customer updated }
 *       400: { description: Invalid customer }
 *       403: { description: Forbidden }
 *       404: { description: Customer not found }
 */
router.patch('/customers/:id', authenticate, authorize('sales_officer', 'manager', 'admin'), validateId, validate(customerUpdateSchema), asyncHandler(controller.updateCustomer));

/** @swagger
 * /api/v1/products:
 *   get:
 *     summary: List products with optional name or SKU search
 *     tags: [Products]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: query, name: page, schema: { type: integer, default: 1 } }, { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }, { in: query, name: search, description: Case-insensitive match against product name or SKU, schema: { type: string } }]
 *     responses:
 *       200: { description: Products retrieved }
 *       403: { description: Forbidden }
 */
router.get('/products', authenticate, authorize('sales_officer', 'warehouse_officer', 'manager', 'admin'), validateNameQuery, asyncHandler(controller.listProducts));

/** @swagger
 * /api/v1/products:
 *   post:
 *     summary: Create a product
 *     tags: [Products]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [sku, name, unit_price], properties: { sku: { type: string }, name: { type: string }, unit: { type: string }, unit_price: { type: string }, reorder_level: { type: string } } }
 *     responses:
 *       201: { description: Product created }
 *       400: { description: Invalid product }
 *       403: { description: Forbidden }
 *       409: { description: Duplicate SKU }
 */
router.post('/products', authenticate, authorize('admin', 'warehouse_officer'), validate(productCreateSchema), asyncHandler(controller.createProduct));

/** @swagger
 * /api/v1/products/{id}:
 *   patch:
 *     summary: Update a product
 *     tags: [Products]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: integer } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, properties: { sku: { type: string }, name: { type: string }, unit: { type: string }, unit_price: { type: string }, reorder_level: { type: string }, is_active: { type: boolean } } }
 *     responses:
 *       200: { description: Product updated }
 *       400: { description: Invalid product }
 *       403: { description: Forbidden }
 *       404: { description: Product not found }
 *       409: { description: Duplicate SKU }
 */
router.patch('/products/:id', authenticate, authorize('admin', 'warehouse_officer'), validateId, validate(productUpdateSchema), asyncHandler(controller.updateProduct));

/** @swagger
 * /api/v1/warehouses:
 *   get:
 *     summary: List warehouses
 *     tags: [Warehouses]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: query, name: page, schema: { type: integer, default: 1 } }, { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }, { in: query, name: search, schema: { type: string } }]
 *     responses:
 *       200: { description: Warehouses retrieved }
 */
router.get('/warehouses', authenticate, validateNameQuery, asyncHandler(controller.listWarehouses));

/** @swagger
 * /api/v1/warehouses:
 *   post:
 *     summary: Create a warehouse
 *     tags: [Warehouses]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [name], properties: { name: { type: string }, location: { type: string } } }
 *     responses:
 *       201: { description: Warehouse created }
 *       400: { description: Invalid warehouse }
 *       403: { description: Forbidden }
 */
router.post('/warehouses', authenticate, authorize('admin'), validate(warehouseSchema), asyncHandler(controller.createWarehouse));

module.exports = router;
