const service = require('../services/payment.service');
const { parsePagination } = require('../utils/pagination');
function respond(res, status, data, message) { return res.status(status).json({ success: true, data, message }); }
async function create(req, res) { return respond(res, 201, await service.create(req.validated.id, req.body, req.user), 'Payment recorded successfully'); }
async function openOrders(req, res) {
  return respond(res, 200, await service.openOrders(req.validated.id, req.user), 'Open orders retrieved successfully');
}
async function createReceipt(req, res) {
  return respond(res, 201, await service.createReceipt(req.validated.id, req.body, req.user), 'Receipt recorded successfully');
}
async function list(req, res) {
  const data = await service.list({ ...req.paymentFilters, actor: req.user });
  return respond(res, 200, data, 'Payments retrieved successfully');
}
async function customerLedger(req, res) {
  const data = await service.customerLedger(req.validated.id, { ...req.pagination, actor: req.user });
  return respond(res, 200, data, 'Customer ledger retrieved successfully');
}
module.exports = { create, openOrders, createReceipt, list, customerLedger };
