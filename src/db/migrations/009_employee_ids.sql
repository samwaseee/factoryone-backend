ALTER TABLE users ADD COLUMN employee_id TEXT;

WITH numbered_users AS (
  SELECT id, ROW_NUMBER() OVER (ORDER BY id) AS employee_number
  FROM users
)
UPDATE users
SET employee_id = 'EMP-' || LPAD(
  numbered_users.employee_number::TEXT,
  GREATEST(4, LENGTH(numbered_users.employee_number::TEXT)),
  '0'
)
FROM numbered_users
WHERE users.id = numbered_users.id;

ALTER TABLE users ALTER COLUMN employee_id SET NOT NULL;
ALTER TABLE users ADD CONSTRAINT users_employee_id_format_check
  CHECK (employee_id ~ '^EMP-[0-9]{4,}$');
CREATE UNIQUE INDEX users_employee_id_ci_unique ON users (LOWER(employee_id));

CREATE SEQUENCE users_employee_id_seq;
SELECT setval('users_employee_id_seq', GREATEST(COUNT(*), 1), COUNT(*) > 0) FROM users;

CREATE FUNCTION assign_user_employee_id() RETURNS TRIGGER AS $$
DECLARE
  employee_number BIGINT;
BEGIN
  IF NEW.employee_id IS NULL OR NEW.employee_id = '' THEN
    employee_number := nextval('users_employee_id_seq');
    NEW.employee_id := 'EMP-' || LPAD(
      employee_number::TEXT,
      GREATEST(4, LENGTH(employee_number::TEXT)),
      '0'
    );
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER users_assign_employee_id
BEFORE INSERT ON users
FOR EACH ROW EXECUTE FUNCTION assign_user_employee_id();
