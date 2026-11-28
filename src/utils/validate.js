function validate(schema, source = 'body') {
  return (req, res, next) => {
    const parsed = schema.safeParse(req[source]);
    if (!parsed.success) {
      const error = new Error(`Invalid ${source}`);
      error.status = 400;
      return next(error);
    }
    req[source] = parsed.data;
    return next();
  };
}

module.exports = validate;
