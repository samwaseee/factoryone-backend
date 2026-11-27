const express = require('express');
const { z } = require('zod');
const {
  getDemoAccounts,
  getMe,
  login,
} = require('../controllers/auth.controller');
const authenticate = require('../middleware/authenticate');
const asyncHandler = require('../utils/asyncHandler');

const router = express.Router();
const loginSchema = z.object({
  email: z.string().trim().email().transform((email) => email.toLowerCase()),
  password: z.string().min(1),
});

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
 *     summary: Log in with email and password
 *     tags: [Authentication]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email, password]
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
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
router.post('/login', validateLogin, asyncHandler(login));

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
