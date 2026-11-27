CREATE TYPE user_role AS ENUM (
  'employee',
  'manager',
  'hr_officer',
  'warehouse_officer',
  'sales_officer',
  'transporter',
  'admin'
);

CREATE TYPE request_status AS ENUM (
  'pending',
  'approved',
  'rejected'
);

CREATE TYPE attendance_status AS ENUM (
  'present',
  'late',
  'absent',
  'half_day'
);

CREATE TABLE departments (
  id SERIAL PRIMARY KEY,
  name VARCHAR(100) NOT NULL UNIQUE
);

CREATE TABLE shifts (
  id SERIAL PRIMARY KEY,
  name VARCHAR(100) NOT NULL UNIQUE
);

CREATE TABLE users (
  id SERIAL PRIMARY KEY,
  full_name VARCHAR(150) NOT NULL,
  email VARCHAR(255) NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role user_role NOT NULL,
  department_id INT REFERENCES departments(id),
  manager_id INT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE attendance (
  id SERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES users(id),
  shift_id INT NOT NULL REFERENCES shifts(id),
  status attendance_status NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE approval_requests (
  id SERIAL PRIMARY KEY
);

CREATE TABLE approval_steps (
  id SERIAL PRIMARY KEY,
  approval_id INT NOT NULL REFERENCES approval_requests(id) ON DELETE CASCADE,
  step_order INT NOT NULL,
  approver_role user_role NOT NULL,
  approver_id INT REFERENCES users(id),
  status request_status NOT NULL DEFAULT 'pending',
  comment TEXT,
  acted_at TIMESTAMPTZ
);

CREATE TABLE audit_logs (
  id SERIAL PRIMARY KEY,
  actor_id INT NOT NULL REFERENCES users(id),
  entity_type VARCHAR NOT NULL,
  entity_id INT NOT NULL,
  action VARCHAR NOT NULL,
  old_status VARCHAR,
  new_status VARCHAR,
  metadata JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_audit_logs_entity ON audit_logs (entity_type, entity_id);
