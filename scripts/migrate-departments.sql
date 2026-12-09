-- Stage 2 CRM: Departments.
-- Run BEFORE deploying the code that reads/writes these columns, so the API
-- never queries a missing column. Safe to run more than once.
--
--   psql "$DATABASE_URL" -f scripts/migrate-departments.sql
--
-- `npm run db:push` afterwards reconciles constraints/indexes with the schema.

ALTER TABLE plans
  ADD COLUMN IF NOT EXISTS department_limit integer NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS departments (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS departments_owner_name_idx
  ON departments (user_id, name);

-- The agent's department (plain id; the delete route clears it explicitly).
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS department_id integer;

-- The chat's routed department (FK clears on department delete).
ALTER TABLE chat_contacts
  ADD COLUMN IF NOT EXISTS department_id integer REFERENCES departments(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS chat_contacts_department_idx
  ON chat_contacts (department_id);
