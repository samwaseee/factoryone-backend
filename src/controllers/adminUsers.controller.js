const adminUsersService = require('../services/adminUsers.service');

async function overview(req, res) {
  const data = await adminUsersService.overview();
  res.status(200).json({ success: true, data, message: 'Admin overview retrieved successfully' });
}

async function listUsers(req, res) {
  const data = await adminUsersService.listUsers(req.userFilters);
  res.status(200).json({ success: true, data, message: 'Users retrieved successfully' });
}

async function getUser(req, res) {
  const data = await adminUsersService.getUser(req.validated.id);
  res.status(200).json({ success: true, data, message: 'User retrieved successfully' });
}

async function approveUser(req, res) {
  const data = await adminUsersService.approveUser(req.validated.id, req.body, req.user, req.ip);
  res.status(200).json({ success: true, data, message: 'User approved successfully' });
}

async function rejectUser(req, res) {
  const data = await adminUsersService.rejectUser(req.validated.id, req.body.reason, req.user, req.ip);
  res.status(200).json({ success: true, data, message: 'User rejected successfully' });
}

async function updateUser(req, res) {
  const data = await adminUsersService.updateUser(req.validated.id, req.body, req.user, req.ip);
  res.status(200).json({ success: true, data, message: 'User updated successfully' });
}

async function listAuditLogs(req, res) {
  const data = await adminUsersService.listAuditLogs(req.auditFilters);
  res.status(200).json({ success: true, data, message: 'Audit logs retrieved successfully' });
}

module.exports = { overview, listUsers, getUser, approveUser, rejectUser, updateUser, listAuditLogs };
