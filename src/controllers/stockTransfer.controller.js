const service = require('../services/stockTransfer.service');

async function create(req, res) {
  const data = await service.create(req.body, req.user.id);
  res.status(201).json({ success: true, data, message: 'Stock transfer submitted successfully' });
}
async function list(req, res) {
  const data = await service.list({ ...req.transferFilters, actor: req.user });
  res.status(200).json({ success: true, data, message: 'Stock transfers retrieved successfully' });
}
async function detail(req, res) {
  const data = await service.detail(req.validated.id, req.user);
  res.status(200).json({ success: true, data, message: 'Stock transfer retrieved successfully' });
}
async function cancel(req, res) {
  const data = await service.cancel(req.validated.id, req.user.id);
  res.status(200).json({ success: true, data, message: 'Stock transfer cancelled successfully' });
}

module.exports = { create, list, detail, cancel };
