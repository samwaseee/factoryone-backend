const {
  login: loginUser,
  register: registerUser,
  getProfile,
  getDemoAccounts: listDemoAccounts,
} = require('../services/auth.service');

async function login(req, res) {
  const data = await loginUser(req.body.identifier || req.body.email, req.body.password, req.ip);
  res.status(200).json({
    success: true,
    data,
    message: 'Login successful',
  });
}

async function register(req, res) {
  await registerUser(req.body, { ip: req.ip });
  const message = 'Request received. An admin will review it.';
  res.status(202).json({
    success: true,
    data: { message },
    message,
  });
}

async function getMe(req, res) {
  const user = await getProfile(req.user.id);
  res.status(200).json({
    success: true,
    data: user,
    message: 'Profile retrieved successfully',
  });
}

async function getDemoAccounts(req, res) {
  if (process.env.ENABLE_DEMO_ACCOUNTS !== 'true') {
    const error = new Error('Not found');
    error.status = 404;
    throw error;
  }
  const accounts = await listDemoAccounts();
  res.status(200).json({
    success: true,
    data: accounts,
    message: 'Demo accounts retrieved successfully',
  });
}

module.exports = { login, register, getMe, getDemoAccounts };
