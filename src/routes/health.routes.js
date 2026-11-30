const express = require('express');
const asyncHandler = require('../utils/asyncHandler');
const { getHealth } = require('../controllers/health.controller');

const router = express.Router();

/**
 * @swagger
 * /api/v1/health:
 *   get:
 *     summary: Check API liveness
 *     tags: [Health]
 *     responses:
 *       200:
 *         description: API process is responding; this endpoint does not query the database
 */
router.get('/', asyncHandler(getHealth));

module.exports = router;
