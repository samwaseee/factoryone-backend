function errorHandler(error, req, res, next) {
  if (res.headersSent) {
    return next(error);
  }

  const status = Number.isInteger(error.status) ? error.status : 500;
  if (status >= 500) {
    console.error(error);
  }

  res.status(status).json({
    success: false,
    data: error.details ?? null,
    message: status === 503
      ? 'Service unavailable'
      : status >= 500
        ? 'Internal server error'
        : error.message,
  });
}

module.exports = errorHandler;
