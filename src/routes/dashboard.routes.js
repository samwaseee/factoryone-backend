const express = require('express');
const authenticate = require('../middleware/authenticate');
const authorize = require('../middleware/authorize');
const asyncHandler = require('../utils/asyncHandler');
const controller = require('../controllers/dashboard.controller');

const router = express.Router();

/** @swagger
 * /api/v1/dashboard/summary:
 *   get:
 *     summary: Get a role-scoped sales, collections, receivables, inventory, and transfer summary
 *     tags: [Dashboard]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Dashboard summary retrieved; money and quantities are decimal strings, and unavailable role sections are null }
 *       401: { description: Authentication required }
 *       403: { description: Forbidden }
 */
router.get('/summary', authenticate, authorize('admin', 'manager', 'sales_officer', 'warehouse_officer', 'employee', 'hr_officer'), asyncHandler(controller.summary));

module.exports = router;
