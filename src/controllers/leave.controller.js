const leaveService = require('../services/leave.service');

async function createLeave(req, res) {
  const data = await leaveService.createLeave(req.user.id, req.body);
  res.status(201).json({ success: true, data, message: 'Leave request submitted successfully' });
}

async function getMine(req, res) {
  const data = await leaveService.getMine(req.user.id);
  res.status(200).json({ success: true, data, message: 'Leave requests retrieved successfully' });
}

async function cancelLeave(req, res) {
  const data = await leaveService.cancelLeave(req.user.id, Number(req.params.id));
  res.status(200).json({ success: true, data, message: 'Leave request cancelled successfully' });
}

module.exports = { createLeave, getMine, cancelLeave };
