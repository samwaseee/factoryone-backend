const service = require('../services/notification.service');
async function list(req, res) {
  const { page, limit } = req.pagination;
  const data = await service.list(req.user.id, page, limit);
  res.status(200).json({ success: true, data, message: 'Notifications retrieved successfully' });
}
async function unreadCount(req, res) {
  const data = await service.unreadCount(req.user.id);
  res.status(200).json({ success: true, data, message: 'Unread count retrieved successfully' });
}
async function markRead(req, res) {
  const data = await service.markRead(req.user.id, Number(req.params.id));
  res.status(200).json({ success: true, data, message: 'Notification marked as read' });
}
async function markAllRead(req, res) {
  const data = await service.markAllRead(req.user.id);
  res.status(200).json({ success: true, data, message: 'Notifications marked as read' });
}
module.exports = { list, unreadCount, markRead, markAllRead };
