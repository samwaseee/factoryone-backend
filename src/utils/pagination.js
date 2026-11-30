const { z } = require('zod');

const paginationSchema = z.object({
  page: z.coerce.number().int().positive().optional().default(1),
  limit: z.coerce.number().int().positive().optional().default(20).transform((limit) => Math.min(100, limit)),
});

function parsePagination(query) {
  const parsed = paginationSchema.safeParse(query);
  if (!parsed.success) {
    const error = new Error('Invalid pagination parameters');
    error.status = 400;
    throw error;
  }
  return parsed.data;
}

function validatePagination(req, res, next) {
  try {
    req.pagination = parsePagination(req.query);
    return next();
  } catch (error) {
    return next(error);
  }
}

module.exports = { paginationSchema, parsePagination, validatePagination };
