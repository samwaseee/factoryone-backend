const service = require('../services/salesOrder.service');
const { parsePagination } = require('../utils/pagination');
function respond(res, status, data, message) { return res.status(status).json({ success: true, data, message }); }
async function create(req, res) { return respond(res, 201, await service.create(req.body, req.user), 'Sales order created successfully'); }
async function list(req, res) {
  const data = await service.list({ ...req.orderFilters, actor: req.user });
  return respond(res, 200, data, 'Sales orders retrieved successfully');
}
async function detail(req, res) { return respond(res, 200, await service.detail(req.validated.id, req.user), 'Sales order retrieved successfully'); }
async function confirm(req, res) { return respond(res, 200, await service.confirm(req.validated.id, req.user, req.body), 'Sales order confirmed successfully'); }
async function cancel(req, res) { return respond(res, 200, await service.cancel(req.validated.id, req.user), 'Sales order cancelled successfully'); }
module.exports = { create, list, detail, confirm, cancel };
