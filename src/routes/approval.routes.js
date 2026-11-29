const express = require('express');
const { z } = require('zod');
const authenticate = require('../middleware/authenticate');
const asyncHandler = require('../utils/asyncHandler');
const controller = require('../controllers/approval.controller');
const router = express.Router();
const idSchema = z.coerce.number().int().positive();
const decisionSchema = z.object({ decision: z.enum(['approved', 'rejected']), comment: z.string().trim().max(2000).optional() });
function validateId(req, res, next) {
  const parsed = idSchema.safeParse(req.params.id);
  if (!parsed.success) return next(Object.assign(new Error('Invalid approval id'), { status: 400 }));
  req.params.id = String(parsed.data);
  next();
}
function validateDecision(req, res, next) {
  const parsed = decisionSchema.safeParse(req.body);
  if (!parsed.success) return next(Object.assign(new Error('Invalid decision request'), { status: 400 }));
  req.body = parsed.data;
  next();
}

/** @swagger
 * /api/v1/approvals/pending:
 *   get:
 *     summary: List approvals assigned to the caller
 *     tags: [Approvals]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Pending approvals retrieved }
 */
router.get('/pending', authenticate, asyncHandler(controller.getPending));
/** @swagger
 * /api/v1/approvals/history:
 *   get:
 *     summary: List approvals decided by the caller
 *     tags: [Approvals]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Approval history retrieved }
 */
router.get('/history', authenticate, asyncHandler(controller.getHistory));
/** @swagger
 * /api/v1/approvals/{id}:
 *   get:
 *     summary: Get approval details and history
 *     tags: [Approvals]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: integer }
 *     responses:
 *       200: { description: Approval retrieved }
 *       403: { description: Not permitted to view approval }
 *       404: { description: Approval not found }
 */
router.get('/:id', authenticate, validateId, asyncHandler(controller.getDetail));
/** @swagger
 * /api/v1/approvals/{id}/decision:
 *   post:
 *     summary: Approve or reject a request
 *     tags: [Approvals]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: integer }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [decision]
 *             properties:
 *               decision: { type: string, enum: [approved, rejected] }
 *               comment: { type: string }
 *     responses:
 *       200: { description: Decision recorded }
 *       400: { description: Invalid decision }
 *       403: { description: Not authorized to decide }
 *       404: { description: Approval not found }
 *       409: { description: "Approval already decided, requester attempting self-approval, or transfer has insufficient stock" }
 */
router.post('/:id/decision', authenticate, validateId, validateDecision, asyncHandler(controller.decide));
module.exports = router;
