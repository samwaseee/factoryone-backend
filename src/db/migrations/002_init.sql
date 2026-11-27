-- 002_align_schema.sql
-- Brings the minimal 001 schema up to the full FactoryOne design.
-- Keeps users.full_name as created by 001.

-- ---------- Enums (create only if missing) ----------
DO $$ BEGIN
  CREATE TYPE request_status AS ENUM ('pending', 'approved', 'rejected', 'cancelled');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE approval_type AS ENUM ('leave', 'purchase', 'vrs');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE leave_type AS ENUM ('annual', 'sick', 'casual', 'unpaid');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ---------- users ----------
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_active   BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone       VARCHAR(30);
ALTER TABLE users ADD COLUMN IF NOT EXISTS designation VARCHAR(100);
CREATE INDEX IF NOT EXISTS idx_users_manager ON users(manager_id);

-- ---------- user_shifts ----------
CREATE TABLE IF NOT EXISTS user_shifts (
  user_id   INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  shift_id  INT NOT NULL REFERENCES shifts(id),
  work_date DATE NOT NULL,
  PRIMARY KEY (user_id, work_date)
);

-- ---------- attendance ----------
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS work_date DATE NOT NULL DEFAULT CURRENT_DATE;
ALTER TABLE attendance ALTER COLUMN work_date DROP DEFAULT;
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS check_in  TIMESTAMPTZ;
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS check_out TIMESTAMPTZ;
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS latitude  DOUBLE PRECISION;
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION;
CREATE UNIQUE INDEX IF NOT EXISTS uq_attendance_user_date ON attendance(user_id, work_date);

-- ---------- leave_requests ----------
CREATE TABLE IF NOT EXISTS leave_requests (
  id         SERIAL PRIMARY KEY,
  user_id    INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type       leave_type NOT NULL,
  from_date  DATE NOT NULL,
  to_date    DATE NOT NULL,
  reason     TEXT,
  status     request_status NOT NULL DEFAULT 'pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (to_date >= from_date)
);
CREATE INDEX IF NOT EXISTS idx_leave_user ON leave_requests(user_id, status);

-- ---------- approval_requests (generic engine) ----------
ALTER TABLE approval_requests ADD COLUMN IF NOT EXISTS type         approval_type;
ALTER TABLE approval_requests ADD COLUMN IF NOT EXISTS reference_id INT;
ALTER TABLE approval_requests ADD COLUMN IF NOT EXISTS requester_id INT REFERENCES users(id);
ALTER TABLE approval_requests ADD COLUMN IF NOT EXISTS approver_id  INT REFERENCES users(id);
ALTER TABLE approval_requests ADD COLUMN IF NOT EXISTS status       request_status NOT NULL DEFAULT 'pending';
ALTER TABLE approval_requests ADD COLUMN IF NOT EXISTS comment      TEXT;
ALTER TABLE approval_requests ADD COLUMN IF NOT EXISTS created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE approval_requests ADD COLUMN IF NOT EXISTS decided_at   TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_approvals_approver ON approval_requests(approver_id, status);

-- ---------- approval_history (per-approval audit trail) ----------
CREATE TABLE IF NOT EXISTS approval_history (
  id          SERIAL PRIMARY KEY,
  approval_id INT NOT NULL REFERENCES approval_requests(id) ON DELETE CASCADE,
  actor_id    INT NOT NULL REFERENCES users(id),
  action      VARCHAR(30) NOT NULL,
  comment     TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ---------- notifications ----------
CREATE TABLE IF NOT EXISTS notifications (
  id         SERIAL PRIMARY KEY,
  user_id    INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title      VARCHAR(150) NOT NULL,
  body       TEXT,
  is_read    BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, is_read);