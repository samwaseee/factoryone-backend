const approvalService = require('../services/approval/approval.service');
const queryService = require('../services/approval/approval-query.service');

async function getPending(req, res) {
  const data = await queryService.pending(req.user.id);
  res.status(200).json({ success: true, data, message: 'Pending approvals retrieved successfully' });
}
async function getHistory(req, res) {
  const data = await queryService.history(req.user.id);
  res.status(200).json({ success: true, data, message: 'Approval history retrieved successfully' });
}
async function getDetail(req, res) {
  const data = await queryService.detail(Number(req.params.id), req.user);
  res.status(200).json({ success: true, data, message: 'Approval retrieved successfully' });
}
async function decide(req, res) {
  const data = await approvalService.decide({ approvalId: Number(req.params.id), actor: req.user, ...req.body });
  res.status(200).json({ success: true, data, message: `Request ${data.status} successfully` });
}
module.exports = { getPending, getHistory, getDetail, decide };
