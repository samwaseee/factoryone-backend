function validate(schema, source = 'body') {
  return (req, res, next) => {
    const parsed = schema.safeParse(req[source]);
    if (!parsed.success) {
      const error = new Error(`Invalid ${source}`);
      error.status = 400;
      error.details = {
        errors: parsed.error.issues.map((issue) => {
          const isDefaultRegexMessage = issue.code === 'invalid_format'
            && issue.format === 'regex'
            && (issue.message === `Invalid string: must match pattern ${issue.pattern}`
              || issue.message === 'Invalid input');
          return {
            field: issue.path.length ? issue.path.join('.') : source,
            message: isDefaultRegexMessage ? 'Invalid format' : issue.message,
          };
        }),
      };
      return next(error);
    }
    req[source] = parsed.data;
    return next();
  };
}

module.exports = validate;
