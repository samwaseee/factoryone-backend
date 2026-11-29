const service = require('../services/stock.service');
const { parsePagination } = require('../utils/pagination');

function filters(req) {
  return req.stockFilters || { ...parsePagination(req.query), warehouseId: null, productId: null };
}
async function list(req, res) {
  const data = await service.list(filters(req));
  res.status(200).json({ success: true, data, message: 'Stock balances retrieved successfully' });
}
async function movements(req, res) {
  const data = await service.movements(filters(req));
  res.status(200).json({ success: true, data, message: 'Stock movements retrieved successfully' });
}
async function availability(req, res) {
  const data = await service.availability(req.availabilityFilters);
  res.status(200).json({ success: true, data, message: 'Stock availability retrieved successfully' });
}
async function stockIn(req, res) {
  const data = await service.stockIn(req.body, req.user.id);
  res.status(201).json({ success: true, data, message: 'Stock received successfully' });
}
async function adjustment(req, res) {
  const data = await service.adjustment(req.body, req.user.id);
  res.status(201).json({ success: true, data, message: 'Stock adjusted successfully' });
}
module.exports = { list, movements, availability, stockIn, adjustment };
