class ApiError extends Error {
  constructor(message, status, details, code) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    if (details !== undefined) this.details = details;
    if (code !== undefined) this.apiCode = code;
  }
}

module.exports = ApiError;
