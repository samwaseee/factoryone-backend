const service = require('../services/dashboard.service');

async function summary(req, res) {
  const data = await service.summary(req.user);
  return res.status(200).json({ success: true, data, message: 'Dashboard summary retrieved successfully' });
}

module.exports = { summary };
