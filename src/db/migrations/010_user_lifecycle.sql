-- src/db/migrate.js applies each migration inside one transaction.

-- Add lifecycle state; existing users receive the active default.
-- Adds a column to the existing users table.
ALTER TABLE users ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active';
-- Adds a column to the existing users table.
ALTER TABLE users ADD COLUMN IF NOT EXISTS signup_note TEXT;
-- Adds a column to the existing users table.
ALTER TABLE users ADD COLUMN IF NOT EXISTS rejection_reason TEXT;
-- Adds a column and self-reference to the existing users table.
ALTER TABLE users ADD COLUMN IF NOT EXISTS approved_by INT REFERENCES users(id);
-- Adds a column to the existing users table.
ALTER TABLE users ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ;
-- Adds a column to the existing users table and initializes existing rows.
ALTER TABLE users ADD COLUMN IF NOT EXISTS status_changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
-- Adds phone only on installations where the existing migration did not provide it.
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone VARCHAR(30);

-- Permit users who have not been approved to have no employee ID yet.
-- Relaxes the existing column constraint without changing any stored IDs.
ALTER TABLE users ALTER COLUMN employee_id DROP NOT NULL;

-- Add the requested audit fields when absent; the existing names and ID type remain unchanged.
-- Adds a missing audit column; this is a no-op on the existing schema.
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS entity_type TEXT;
-- Adds a missing audit column; this is a no-op on the existing schema.
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS entity_id TEXT;
-- Adds a missing audit column; existing nullable metadata is normalized below.
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::jsonb;
-- Adds a missing audit column.
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS ip TEXT;
-- Adds a missing audit column.
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- Public registrations and unidentified login attempts have no user actor.
-- Relaxes the existing actor constraint while preserving all actor values.
ALTER TABLE audit_logs ALTER COLUMN actor_id DROP NOT NULL;

-- Preserve old audit rows while normalizing nullable metadata to the new default.
-- Fills only existing NULL metadata; no audit rows are removed.
UPDATE audit_logs SET metadata = '{}'::jsonb WHERE metadata IS NULL;
-- Updates the default on the existing metadata column.
ALTER TABLE audit_logs ALTER COLUMN metadata SET DEFAULT '{}'::jsonb;
-- Tightens the existing metadata constraint after NULL values are filled.
ALTER TABLE audit_logs ALTER COLUMN metadata SET NOT NULL;

-- Add the status constraint only once.
-- Adds an idempotent constraint to the existing users table.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'users'::regclass AND conname = 'users_status_check'
  ) THEN
    ALTER TABLE users
      ADD CONSTRAINT users_status_check
      CHECK (status IN ('pending', 'active', 'rejected', 'disabled'));
  END IF;
END $$;

-- Pending and rejected users may lack an employee ID; active and disabled users may not.
-- Adds an idempotent constraint to the existing users table.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'users'::regclass AND conname = 'users_employee_id_status_check'
  ) THEN
    ALTER TABLE users
      ADD CONSTRAINT users_employee_id_status_check
      CHECK (status IN ('pending', 'rejected') OR employee_id IS NOT NULL)
      NOT VALID;
  END IF;
END $$;
-- Validates the existing users table against the new employee-ID invariant.
ALTER TABLE users VALIDATE CONSTRAINT users_employee_id_status_check;

-- Preserve assigned IDs on every update and allocate one only when a user becomes active.
-- Replaces the existing trigger function without deleting its sequence or stored IDs.
CREATE OR REPLACE FUNCTION assign_user_employee_id() RETURNS TRIGGER AS $$
DECLARE
  employee_number BIGINT;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.employee_id IS NOT NULL THEN
      NEW.employee_id := OLD.employee_id;
      RETURN NEW;
    END IF;
  END IF;

  IF NEW.status IN ('pending', 'rejected') THEN
    NEW.employee_id := NULL;
    RETURN NEW;
  END IF;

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

-- Recreate the existing trigger so inserts and lifecycle/ID updates use the revised function.
-- Replaces only the existing trigger; it does not alter user rows.
DROP TRIGGER IF EXISTS users_assign_employee_id ON users;
-- Recreates the employee-ID trigger on the existing users table.
CREATE TRIGGER users_assign_employee_id
BEFORE INSERT OR UPDATE OF status, employee_id ON users
FOR EACH ROW EXECUTE FUNCTION assign_user_employee_id();

-- Support newest-first audit browsing and common actor/action filters.
CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at_desc ON audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_actor_id ON audit_logs (actor_id);
CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON audit_logs (action);
