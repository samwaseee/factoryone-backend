const express = require('express');
const { z } = require('zod');
const authenticate = require('../middleware/authenticate');
const asyncHandler = require('../utils/asyncHandler');
const controller = require('../controllers/notification.controller');
const router = express.Router();
const querySchema = z.object({
  page: z.coerce.number().int().positive().optional().default(1),
  limit: z.coerce.number().int().optional().default(20),
});
const idSchema = z.coerce.number().int().positive();
function validateQuery(req, res, next) {
  const parsed = querySchema.safeParse(req.query);
  if (!parsed.success) return next(Object.assign(new Error('Invalid pagination parameters'), { status: 400 }));
  req.pagination = {
    page: parsed.data.page,
    limit: Math.min(100, Math.max(1, parsed.data.limit)),
  };
  next();
}
function validateId(req, res, next) {
  const parsed = idSchema.safeParse(req.params.id);
  if (!parsed.success) return next(Object.assign(new Error('Invalid notification id'), { status: 400 }));
  req.params.id = String(parsed.data);
  next();
}
/** @swagger
 * /api/v1/notifications:
 *   get:
 *     summary: List the caller's notifications
 *     tags: [Notifications]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: page
 *         schema: { type: integer, minimum: 1, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, minimum: 1, maximum: 100, default: 20 }
 *     responses:
 *       200: { description: Notifications retrieved }
 */
router.get('/', authenticate, validateQuery, asyncHandler(controller.list));
/** @swagger
 * /api/v1/notifications/unread-count:
 *   get:
 *     summary: Count the caller's unread notifications
 *     tags: [Notifications]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Unread count retrieved }
 */
router.get('/unread-count', authenticate, asyncHandler(controller.unreadCount));
/** @swagger
 * /api/v1/notifications/{id}/read:
 *   patch:
 *     summary: Mark a notification as read
 *     tags: [Notifications]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: integer }
 *     responses:
 *       200: { description: Notification marked read }
 *       403: { description: Not the notification owner }
 *       404: { description: Notification not found }
 */
router.patch('/:id/read', authenticate, validateId, asyncHandler(controller.markRead));
/** @swagger
 * /api/v1/notifications/read-all:
 *   post:
 *     summary: Mark all caller notifications as read
 *     tags: [Notifications]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: All notifications marked read }
 */
router.post('/read-all', authenticate, asyncHandler(controller.markAllRead));
module.exports = router;
