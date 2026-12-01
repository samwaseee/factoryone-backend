const service = require('../services/masterData.service');
function pagination(req) { return req.masterFilters; }
function respond(res, status, data, message) {
  return res.status(status).json({ success: true, data, message });
}

async function listCustomers(req, res) { return respond(res, 200, await service.listCustomers(pagination(req), req.user), 'Customers retrieved successfully'); }
async function getCustomer(req, res) { return respond(res, 200, await service.getCustomer(req.validated.id, req.user), 'Customer retrieved successfully'); }
async function createCustomer(req, res) { return respond(res, 201, await service.createCustomer(req.body, req.user.id), 'Customer created successfully'); }
async function updateCustomer(req, res) { return respond(res, 200, await service.updateCustomer(req.validated.id, req.body), 'Customer updated successfully'); }
async function listProducts(req, res) { return respond(res, 200, await service.listProducts(pagination(req)), 'Products retrieved successfully'); }
async function createProduct(req, res) { return respond(res, 201, await service.createProduct(req.body), 'Product created successfully'); }
async function updateProduct(req, res) { return respond(res, 200, await service.updateProduct(req.validated.id, req.body), 'Product updated successfully'); }
async function listWarehouses(req, res) { return respond(res, 200, await service.listWarehouses(pagination(req)), 'Warehouses retrieved successfully'); }
async function createWarehouse(req, res) { return respond(res, 201, await service.createWarehouse(req.body), 'Warehouse created successfully'); }

module.exports = { listCustomers, getCustomer, createCustomer, updateCustomer, listProducts, createProduct, updateProduct, listWarehouses, createWarehouse };
