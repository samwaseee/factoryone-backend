const {
  login: loginUser,
  getProfile,
  getDemoAccounts: listDemoAccounts,
} = require('../services/auth.service');

async function login(req, res) {
  const data = await loginUser(req.body.email, req.body.password);
  res.status(200).json({
    success: true,
    data,
    message: 'Login successful',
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
  const accounts = await listDemoAccounts();
  res.status(200).json({
    success: true,
    data: accounts,
    message: 'Demo accounts retrieved successfully',
  });
}

module.exports = { login, getMe, getDemoAccounts };
