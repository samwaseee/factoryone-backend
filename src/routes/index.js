const express = require('express');
const authRoutes = require('./auth.routes');
const healthRoutes = require('./health.routes');
const leaveRoutes = require('./leave.routes');
const approvalRoutes = require('./approval.routes');
const notificationRoutes = require('./notification.routes');

const router = express.Router();

router.use('/auth', authRoutes);
router.use('/health', healthRoutes);
router.use('/leave', leaveRoutes);
router.use('/approvals', approvalRoutes);
router.use('/notifications', notificationRoutes);

module.exports = router;
