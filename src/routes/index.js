const express = require('express');
const authRoutes = require('./auth.routes');
const healthRoutes = require('./health.routes');
const leaveRoutes = require('./leave.routes');
const approvalRoutes = require('./approval.routes');
const notificationRoutes = require('./notification.routes');
const masterDataRoutes = require('./masterData.routes');
const stockRoutes = require('./stock.routes');
const stockTransferRoutes = require('./stockTransfer.routes');
const salesOrderRoutes = require('./salesOrder.routes');
const paymentRoutes = require('./payment.routes');
const dashboardRoutes = require('./dashboard.routes');
const adminUsersRoutes = require('./adminUsers.routes');

const router = express.Router();

router.use('/auth', authRoutes);
router.use('/admin', adminUsersRoutes);
router.use('/health', healthRoutes);
router.use('/dashboard', dashboardRoutes);
router.use('/leave', leaveRoutes);
router.use('/approvals', approvalRoutes);
router.use('/notifications', notificationRoutes);
router.use('/', masterDataRoutes);
router.use('/stock', stockRoutes);
router.use('/stock-transfers', stockTransferRoutes);
router.use('/sales-orders', salesOrderRoutes);
router.use('/', paymentRoutes);

module.exports = router;
