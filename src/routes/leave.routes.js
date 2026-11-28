const express = require('express');
const { z } = require('zod');
const authenticate = require('../middleware/authenticate');
const asyncHandler = require('../utils/asyncHandler');
const controller = require('../controllers/leave.controller');

const router = express.Router();
const leaveSchema = z.object({
  type: z.enum(['annual', 'sick', 'casual', 'unpaid']),
  from_date: z.iso.date(),
  to_date: z.iso.date(),
  reason: z.string().trim().min(1).max(2000),
}).refine((value) => value.to_date >= value.from_date, { path: ['to_date'], message: 'to_date must be on or after from_date' });
function validate(schema) {
  return (req, res, next) => {
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return next(Object.assign(new Error('Invalid request body'), { status: 400 }));
    req.body = parsed.data;
    next();
  };
}
const idSchema = z.object({ id: z.coerce.number().int().positive() });
function validateId(req, res, next) {
  const parsed = idSchema.safeParse(req.params);
  if (!parsed.success) return next(Object.assign(new Error('Invalid leave id'), { status: 400 }));
  req.params.id = String(parsed.data.id);
  next();
}

/** @swagger
 * /api/v1/leave:
 *   post:
 *     summary: Submit a leave request
 *     tags: [Leave]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [type, from_date, to_date, reason]
 *             properties:
 *               type: { type: string, enum: [annual, sick, casual, unpaid] }
 *               from_date: { type: string, format: date }
 *               to_date: { type: string, format: date }
 *               reason: { type: string }
 *     responses:
 *       201: { description: Leave submitted }
 *       400: { description: Invalid leave request }
 *       409: { description: Leave overlaps an existing request }
 */
router.post('/', authenticate, validate(leaveSchema), asyncHandler(controller.createLeave));

/** @swagger
 * /api/v1/leave/mine:
 *   get:
 *     summary: List the caller's leave requests
 *     tags: [Leave]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Leave requests retrieved }
 */
router.get('/mine', authenticate, asyncHandler(controller.getMine));

/** @swagger
 * /api/v1/leave/{id}/cancel:
 *   post:
 *     summary: Cancel a pending leave request owned by the caller
 *     tags: [Leave]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: integer }
 *     responses:
 *       200: { description: Leave cancelled }
 *       403: { description: Not the owner }
 *       404: { description: Leave not found }
 *       409: { description: Leave is not pending }
 */
router.post('/:id/cancel', authenticate, validateId, asyncHandler(controller.cancelLeave));

module.exports = router;
