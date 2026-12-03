function errorHandler(error, req, res, next) {
  if (res.headersSent) {
    return next(error);
  }

  const postgresErrors = {
    '23505': { status: 409, message: error.constraint === 'products_sku_key' ? 'A product with this SKU already exists' : 'Duplicate value' },
    '23503': { status: 409, message: 'Related record does not exist' },
    '23514': { status: 400, message: 'Value violates a data constraint' },
  };
  const mapped = postgresErrors[error.code];
  const status = mapped?.status ?? (Number.isInteger(error.status) ? error.status : 500);
  const production = process.env.NODE_ENV === 'production';
  if (status >= 500) {
    console.error(production ? error.message : error);
  }

  res.status(status).json({
    success: false,
    data: production && status >= 500 ? null : (error.details ?? null),
    message: mapped?.message ?? (status === 503
      ? 'Service unavailable'
      : status >= 500
        ? 'Internal server error'
        : error.message),
    ...(typeof error.apiCode === 'string' ? { code: error.apiCode } : {}),
  });
}

module.exports = errorHandler;
