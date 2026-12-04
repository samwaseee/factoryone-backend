const express = require('express');
const { z } = require('zod');
const authenticate = require('../middleware/authenticate');
const authorize = require('../middleware/authorize');
const asyncHandler = require('../utils/asyncHandler');
const validate = require('../utils/validate');
const { paginationSchema, parsePagination } = require('../utils/pagination');
const adminUsersService = require('../services/adminUsers.service');
const controller = require('../controllers/adminUsers.controller');

const router = express.Router();
const idSchema = z.object({ id: z.coerce.number().int().positive() });
const userQuerySchema = paginationSchema.extend({
  status: z.enum(adminUsersService.userStatuses).optional(),
  role: z.enum(['employee', 'manager', 'hr_officer', 'warehouse_officer', 'sales_officer', 'transporter', 'admin']).optional(),
  search: z.string().trim().max(200).optional(),
});
const approvalSchema = z.object({
  role: z.enum(adminUsersService.userRoles),
  manager_id: z.coerce.number().int().positive().optional(),
}).strict();
const rejectionSchema = z.object({
  reason: z.string().trim().min(3).max(300),
}).strict();
const updateSchema = z.object({
  role: z.enum(adminUsersService.userRoles).optional(),
  status: z.enum(['active', 'disabled']).optional(),
}).strict().refine((value) => Object.keys(value).length > 0, 'At least one field is required');
const auditQuerySchema = paginationSchema.extend({
  action: z.string().trim().min(1).max(100).optional(),
  actor_id: z.coerce.number().int().positive().optional(),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
}).refine((value) => !value.from || !value.to || value.from <= value.to, {
  path: ['to'],
  message: 'to must be on or after from',
});

function validateId(req, res, next) {
  const parsed = idSchema.safeParse(req.params);
  if (!parsed.success) return next(Object.assign(new Error('Invalid user id'), { status: 400 }));
  req.validated = parsed.data;
  return next();
}

function validateUserQuery(req, res, next) {
  const parsed = userQuerySchema.safeParse(req.query);
  if (!parsed.success) return next(Object.assign(new Error('Invalid user filters'), { status: 400 }));
  req.userFilters = { ...parsePagination(parsed.data), ...parsed.data };
  return next();
}

function validateAuditQuery(req, res, next) {
  const parsed = auditQuerySchema.safeParse(req.query);
  if (!parsed.success) return next(Object.assign(new Error('Invalid audit log filters'), { status: 400 }));
  req.auditFilters = {
    ...parsePagination(parsed.data),
    action: parsed.data.action ?? null,
    actorId: parsed.data.actor_id ?? null,
    from: parsed.data.from ?? null,
    to: parsed.data.to ?? null,
  };
  return next();
}

router.use(authenticate, authorize('admin'));

/**
 * @swagger
 * /api/v1/admin/overview:
 *   get:
 *     summary: Get the admin dashboard overview
 *     tags: [Admin Users]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: User totals, today's activity, and safe recent audit summaries }
 *       401: { description: Authentication required }
 *       403: { description: Admin role required }
 */
router.get('/overview', asyncHandler(controller.overview));

/**
 * @swagger
 * /api/v1/admin/users:
 *   get:
 *     summary: List users for admin management
 *     tags: [Admin Users]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: status, schema: { type: string, enum: [pending, active, rejected, disabled] } }
 *       - { in: query, name: role, schema: { type: string } }
 *       - { in: query, name: search, description: Matches name, email, employee ID, or phone., schema: { type: string } }
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *     responses:
 *       200: { description: Users retrieved without password hashes }
 *       401: { description: Authentication required }
 *       403: { description: Admin role required }
 */
router.get('/users', validateUserQuery, asyncHandler(controller.listUsers));

/**
 * @swagger
 * /api/v1/admin/users/{id}:
 *   get:
 *     summary: Get a user for admin management
 *     tags: [Admin Users]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: integer } }]
 *     responses:
 *       200: { description: User retrieved without password hash }
 *       401: { description: Authentication required }
 *       403: { description: Admin role required }
 *       404: { description: User not found }
 */
router.get('/users/:id', validateId, asyncHandler(controller.getUser));

/**
 * @swagger
 * /api/v1/admin/users/{id}/approve:
 *   post:
 *     summary: Approve a pending user and assign a role
 *     tags: [Admin Users]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: integer } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [role]
 *             additionalProperties: false
 *             properties:
 *               role: { type: string, enum: [sales_officer, manager, warehouse_officer, hr_officer, employee, transporter] }
 *               manager_id: { type: integer }
 *     responses:
 *       200: { description: User approved }
 *       400: { description: Invalid role or manager }
 *       401: { description: Authentication required }
 *       403: { description: Admin role required }
 *       404: { description: User or manager not found }
 *       409: { description: User is not pending }
 */
router.post('/users/:id/approve', validateId, validate(approvalSchema), asyncHandler(controller.approveUser));

/**
 * @swagger
 * /api/v1/admin/users/{id}/reject:
 *   post:
 *     summary: Reject a pending user
 *     tags: [Admin Users]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: integer } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [reason], additionalProperties: false, properties: { reason: { type: string, minLength: 3, maxLength: 300 } } }
 *     responses:
 *       200: { description: User rejected }
 *       400: { description: Invalid reason }
 *       401: { description: Authentication required }
 *       403: { description: Admin role required }
 *       404: { description: User not found }
 *       409: { description: User is not pending }
 */
router.post('/users/:id/reject', validateId, validate(rejectionSchema), asyncHandler(controller.rejectUser));

/**
 * @swagger
 * /api/v1/admin/users/{id}:
 *   patch:
 *     summary: Change an active or disabled user's role or status
 *     tags: [Admin Users]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: integer } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             additionalProperties: false
 *             properties:
 *               role: { type: string, enum: [sales_officer, manager, warehouse_officer, hr_officer, employee, transporter] }
 *               status: { type: string, enum: [active, disabled] }
 *     responses:
 *       200: { description: User updated }
 *       400: { description: Invalid update }
 *       401: { description: Authentication required }
 *       403: { description: Admin role required }
 *       404: { description: User not found }
 *       409: { description: Pending/rejected user, admin protection, or self-demotion/disable }
 */
router.patch('/users/:id', validateId, validate(updateSchema), asyncHandler(controller.updateUser));

/**
 * @swagger
 * /api/v1/admin/audit-logs:
 *   get:
 *     summary: List audit logs newest first
 *     tags: [Admin Users]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: action, schema: { type: string } }
 *       - { in: query, name: actor_id, schema: { type: integer } }
 *       - { in: query, name: from, schema: { type: string, format: date } }
 *       - { in: query, name: to, schema: { type: string, format: date } }
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *     responses:
 *       200: { description: Audit logs retrieved with actor name and employee ID }
 *       401: { description: Authentication required }
 *       403: { description: Admin role required }
 */
router.get('/audit-logs', validateAuditQuery, asyncHandler(controller.listAuditLogs));

module.exports = router;
