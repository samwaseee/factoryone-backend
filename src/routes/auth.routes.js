const express = require('express');
const rateLimit = require('express-rate-limit');
const { z } = require('zod');
const {
  getDemoAccounts,
  getMe,
  login,
} = require('../controllers/auth.controller');
const authenticate = require('../middleware/authenticate');
const asyncHandler = require('../utils/asyncHandler');

const router = express.Router();
const loginRateLimit = rateLimit({
  windowMs: 60_000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { success: false, data: null, message: 'Too many login attempts; please try again later' },
});
const loginSchema = z.object({
  identifier: z.string().trim().min(1).max(255).optional(),
  email: z.string().trim().email().max(255).optional(),
  password: z.string().min(1),
}).refine((body) => body.identifier || body.email, { path: ['identifier'], message: 'Required' })
  .transform((body) => ({ ...body, identifier: (body.identifier || body.email).trim() }));

function validateLogin(req, res, next) {
  const result = loginSchema.safeParse(req.body);
  if (!result.success) {
    const error = new Error('Invalid login request');
    error.status = 400;
    return next(error);
  }
  req.body = result.data;
  return next();
}

/**
 * @swagger
 * /api/v1/auth/login:
 *   post:
 *     summary: Log in with email or employee ID and password
 *     tags: [Authentication]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [password]
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *                 maxLength: 255
 *                 description: Legacy email field; kept for installed apps.
 *               identifier:
 *                 type: string
 *                 maxLength: 255
 *                 description: Email address or employee ID (for example EMP-0001).
 *               password:
 *                 type: string
 *                 minLength: 1
 *     responses:
 *       200:
 *         description: Login successful
 *       400:
 *         description: Invalid request body
 *       401:
 *         description: Invalid email or password
 */
router.post('/login', loginRateLimit, validateLogin, asyncHandler(login));

/**
 * @swagger
 * /api/v1/auth/me:
 *   get:
 *     summary: Get the authenticated user's profile
 *     tags: [Authentication]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: User profile retrieved
 *       401:
 *         description: Missing, invalid, or expired bearer token
 */
router.get('/me', authenticate, asyncHandler(getMe));

/**
 * @swagger
 * /api/v1/auth/demo-accounts:
 *   get:
 *     summary: List demo accounts when enabled
 *     tags: [Authentication]
 *     responses:
 *       200:
 *         description: Seeded demo accounts
 *       404:
 *         description: Demo accounts are disabled
 */
router.get('/demo-accounts', asyncHandler(getDemoAccounts));

module.exports = router;
