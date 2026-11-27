const express = require('express');
const asyncHandler = require('../utils/asyncHandler');
const { getHealth } = require('../controllers/health.controller');

const router = express.Router();

/**
 * @swagger
 * /api/v1/health:
 *   get:
 *     summary: Check API and database health
 *     tags: [Health]
 *     responses:
 *       200:
 *         description: API and database are healthy
 *       503:
 *         description: Database is unavailable
 */
router.get('/', asyncHandler(getHealth));

module.exports = router;
