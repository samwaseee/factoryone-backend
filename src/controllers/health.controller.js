const { checkDatabaseHealth } = require('../services/health.service');

async function getHealth(req, res) {
  await checkDatabaseHealth();
  res.status(200).json({
    success: true,
    data: { status: 'ok', database: 'connected' },
    message: 'Service is healthy',
  });
}

module.exports = { getHealth };
