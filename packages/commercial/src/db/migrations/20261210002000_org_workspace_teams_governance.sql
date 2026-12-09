-- no-transaction
-- order-dependency: none
-- lock-timeout: 5s
-- statement-timeout: 60s
-- app-grant-table: org_teams
-- app-grant-table: org_team_members
-- app-grant-table: org_invite_links
-- app-grant-table: org_audit_events
-- app-grant-sequence: org_teams_id_seq
-- app-grant-sequence: org_invite_links_id_seq
-- app-grant-sequence: org_audit_events_id_seq
-- OCV5-1176: Organization workspace upgrade — org profile/policy settings, teams & team memberships,
-- shareable invite links, and organization-scoped audit log events.
-- 100% additive zero-downtime Expand-Contract DDL:
--   1. Columns on existing `orgs` / `org_invitations` added metadata-only without inline CHECK/FK scans.
--   2. CHECK / FK constraints on existing tables attached as `NOT VALID` then validated under SHARE UPDATE EXCLUSIVE.
--   3. CONCURRENTLY unique indexes verified via catalog preflight & postflight (`indisvalid`) before schema_migrations commit.

ALTER TABLE orgs
  ADD COLUMN IF NOT EXISTS slug TEXT;

-- compat: metadata-only constant-default column addition on orgs (PG 11+ catalog-only, no heap scan)
ALTER TABLE orgs
  ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';

-- compat: metadata-only constant-default column addition on orgs
ALTER TABLE orgs
  ADD COLUMN IF NOT EXISTS avatar_color TEXT NOT NULL DEFAULT 'terracotta';

-- compat: metadata-only nullable column addition on orgs
ALTER TABLE orgs
  ADD COLUMN IF NOT EXISTS default_member_monthly_budget BIGINT;

-- compat: metadata-only constant-default column addition on orgs
ALTER TABLE orgs
  ADD COLUMN IF NOT EXISTS default_billing_enabled BOOLEAN NOT NULL DEFAULT TRUE;

-- compat: metadata-only constant-default column addition on orgs
ALTER TABLE orgs
  ADD COLUMN IF NOT EXISTS allowed_email_domains TEXT[] NOT NULL DEFAULT '{}'::text[];

-- compat: metadata-only constant-default column addition on orgs
ALTER TABLE orgs
  ADD COLUMN IF NOT EXISTS allow_member_directory BOOLEAN NOT NULL DEFAULT TRUE;

-- compat: metadata-only constant-default column addition on orgs
ALTER TABLE orgs
  ADD COLUMN IF NOT EXISTS low_balance_threshold BIGINT NOT NULL DEFAULT 10000;

-- compat: metadata-only monotonic settings version counter on orgs for sub-millisecond optimistic concurrency control
ALTER TABLE orgs
  ADD COLUMN IF NOT EXISTS settings_version BIGINT NOT NULL DEFAULT 1;

-- compat: attach NOT VALID CHECK constraints on orgs without full-table scan under ACCESS EXCLUSIVE
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'orgs_description_len_chk' AND conrelid = 'orgs'::regclass
  ) THEN
    ALTER TABLE orgs
      ADD CONSTRAINT orgs_description_len_chk
      CHECK (char_length(description) <= 500) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'orgs_avatar_color_chk' AND conrelid = 'orgs'::regclass
  ) THEN
    ALTER TABLE orgs
      ADD CONSTRAINT orgs_avatar_color_chk
      CHECK (avatar_color IN ('terracotta','ink','forest','ocean','amber','plum')) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'orgs_default_member_monthly_budget_chk' AND conrelid = 'orgs'::regclass
  ) THEN
    ALTER TABLE orgs
      ADD CONSTRAINT orgs_default_member_monthly_budget_chk
      CHECK (default_member_monthly_budget IS NULL OR default_member_monthly_budget > 0) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'orgs_low_balance_threshold_chk' AND conrelid = 'orgs'::regclass
  ) THEN
    ALTER TABLE orgs
      ADD CONSTRAINT orgs_low_balance_threshold_chk
      CHECK (low_balance_threshold >= 0) NOT VALID;
  END IF;
END $$;

ALTER TABLE orgs VALIDATE CONSTRAINT orgs_description_len_chk;
ALTER TABLE orgs VALIDATE CONSTRAINT orgs_avatar_color_chk;
ALTER TABLE orgs VALIDATE CONSTRAINT orgs_default_member_monthly_budget_chk;
ALTER TABLE orgs VALIDATE CONSTRAINT orgs_low_balance_threshold_chk;

-- compat: new additive table org_teams; pre-existing binaries do not read or write this table
CREATE TABLE IF NOT EXISTS org_teams (
  id BIGSERIAL PRIMARY KEY,
  org_id BIGINT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  slug TEXT NOT NULL CHECK (char_length(slug) BETWEEN 1 AND 64),
  description TEXT NOT NULL DEFAULT '' CHECK (char_length(description) <= 300),
  color TEXT NOT NULL DEFAULT 'terracotta' CHECK (color IN ('terracotta','ink','forest','ocean','amber','plum')),
  monthly_budget BIGINT CHECK (monthly_budget IS NULL OR monthly_budget > 0),
  created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (org_id, slug),
  -- composite target so org-scoped FKs below can prove team belongs to the same org
  UNIQUE (org_id, id)
);

-- Idempotent self-heal: ensure the composite FK target exists even if an older
-- migration version already created org_teams WITHOUT UNIQUE (org_id, id).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'org_teams_org_id_id_key'
       AND conrelid = 'org_teams'::regclass
  ) THEN
    ALTER TABLE org_teams
      ADD CONSTRAINT org_teams_org_id_id_key UNIQUE (org_id, id);
  END IF;
END $$;

-- compat: new additive table org_team_members with composite FK to org_memberships(org_id, user_id); pre-existing binaries do not read or write this table
CREATE TABLE IF NOT EXISTS org_team_members (
  team_id BIGINT NOT NULL,
  org_id BIGINT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  team_role TEXT NOT NULL DEFAULT 'member' CHECK (team_role IN ('lead','member')),
  added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (team_id, user_id),
  -- team must belong to the same org as the membership row (prevents cross-org team attachment)
  CONSTRAINT org_team_members_org_scope_fkey FOREIGN KEY (org_id, team_id) REFERENCES org_teams(org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, user_id) REFERENCES org_memberships(org_id, user_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_org_team_members_org_user
  ON org_team_members(org_id, user_id);

-- Idempotent self-heal: replace any legacy single-column team FK with the org-scoped
-- composite FK even if org_team_members was created by an older migration version.
DO $$
BEGIN
  ALTER TABLE org_team_members DROP CONSTRAINT IF EXISTS org_team_members_team_id_fkey;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'org_team_members_org_scope_fkey'
       AND conrelid = 'org_team_members'::regclass
  ) THEN
    ALTER TABLE org_team_members
      ADD CONSTRAINT org_team_members_org_scope_fkey
      FOREIGN KEY (org_id, team_id) REFERENCES org_teams(org_id, id) ON DELETE CASCADE;
  END IF;
END $$;

-- compat: additive nullable column org_invitations.team_id + two-step NOT VALID foreign key to org_teams
ALTER TABLE org_invitations
  ADD COLUMN IF NOT EXISTS team_id BIGINT;

DO $$
BEGIN
  -- drop any prior definition (single-column or partial apply) then add the org-consistent composite FK
  ALTER TABLE org_invitations DROP CONSTRAINT IF EXISTS org_invitations_team_id_fkey;
  ALTER TABLE org_invitations
    ADD CONSTRAINT org_invitations_team_id_fkey
    -- composite FK proves the invited team belongs to the inviting org; on team delete only team_id is nulled
    FOREIGN KEY (org_id, team_id) REFERENCES org_teams(org_id, id) ON DELETE SET NULL (team_id) NOT VALID;
END $$;

ALTER TABLE org_invitations VALIDATE CONSTRAINT org_invitations_team_id_fkey;

-- compat: new additive table org_invite_links; pre-existing binaries do not read or write this table
CREATE TABLE IF NOT EXISTS org_invite_links (
  id BIGSERIAL PRIMARY KEY,
  org_id BIGINT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '' CHECK (char_length(label) <= 100),
  org_role TEXT NOT NULL DEFAULT 'member' CHECK (org_role IN ('admin','member')),
  team_id BIGINT,
  max_uses INTEGER CHECK (max_uses IS NULL OR max_uses > 0),
  used_count INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- composite FK proves the link's team belongs to the same org; on team delete only team_id is nulled
  CONSTRAINT org_invite_links_org_scope_fkey FOREIGN KEY (org_id, team_id) REFERENCES org_teams(org_id, id) ON DELETE SET NULL (team_id)
);

CREATE INDEX IF NOT EXISTS idx_org_invite_links_org
  ON org_invite_links(org_id, created_at DESC);

-- Idempotent self-heal: replace any legacy single-column team FK with the org-scoped
-- composite FK even if org_invite_links was created by an older migration version.
DO $$
BEGIN
  ALTER TABLE org_invite_links DROP CONSTRAINT IF EXISTS org_invite_links_team_id_fkey;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'org_invite_links_org_scope_fkey'
       AND conrelid = 'org_invite_links'::regclass
  ) THEN
    ALTER TABLE org_invite_links
      ADD CONSTRAINT org_invite_links_org_scope_fkey
      FOREIGN KEY (org_id, team_id) REFERENCES org_teams(org_id, id) ON DELETE SET NULL (team_id);
  END IF;
END $$;

-- compat: new additive table org_audit_events; pre-existing binaries do not read or write this table
CREATE TABLE IF NOT EXISTS org_audit_events (
  id BIGSERIAL PRIMARY KEY,
  org_id BIGINT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  actor_user_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL DEFAULT 'org',
  target_id TEXT,
  summary TEXT NOT NULL DEFAULT '',
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_org_audit_events_org_time
  ON org_audit_events(org_id, created_at DESC, id DESC);

-- compat: read-only preflight — NEVER auto-revoke pending invitations (data-loss guard).
-- Duplicate pending invites for the same (org_id, lower(email)) must be resolved by an operator
-- before the unique partial index below can be created; abort loudly instead of silently revoking.
-- Only the number of duplicate groups is reported (never emails/org ids) to avoid leaking PII into logs.
DO $$
DECLARE
  dup_groups INT;
BEGIN
  SELECT count(*) INTO dup_groups
    FROM (
      SELECT 1
        FROM org_invitations
       WHERE accepted_at IS NULL AND revoked_at IS NULL
       GROUP BY org_id, lower(email)
      HAVING count(*) > 1
    ) d;
  IF dup_groups > 0 THEN
    RAISE EXCEPTION '20261210002000 fail-loud: % duplicate pending-invitation group(s) require manual resolution (no auto-revoke). Runbook: SELECT org_id, lower(email), count(*) FROM org_invitations WHERE accepted_at IS NULL AND revoked_at IS NULL GROUP BY 1,2 HAVING count(*) > 1; then revoke all but the intended invite per group and re-run migrate.', dup_groups;
  END IF;
END $$;

-- compat: read-only preflight rejecting any stale invalid CONCURRENTLY index before IF NOT EXISTS can skip it
DO $$
DECLARE
  bad_idx TEXT;
BEGIN
  SELECT string_agg(req.name, ', ' ORDER BY req.name)
    INTO bad_idx
    FROM (
      VALUES
        ('uq_orgs_slug', 'orgs'::regclass),
        ('uq_org_invitations_pending_email', 'org_invitations'::regclass)
    ) AS req(name, tbl)
    JOIN pg_class t ON t.oid = req.tbl
    JOIN pg_class c ON c.relname = req.name AND c.relnamespace = t.relnamespace
    LEFT JOIN pg_index i ON i.indexrelid = c.oid
   WHERE c.relkind <> 'i'
      OR i.indrelid <> req.tbl
      OR NOT i.indisvalid
      OR NOT i.indisready
      OR NOT i.indislive
      OR NOT i.indisunique;
  IF bad_idx IS NOT NULL THEN
    RAISE EXCEPTION '20261210002000 fail-loud: pre-existing invalid or mismatched index(es) (%). Runbook: DROP INDEX CONCURRENTLY <name>; then re-run migrate.', bad_idx;
  END IF;
END $$;

-- compat: online CONCURRENTLY partial unique index on orgs.slug
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_orgs_slug
  ON orgs(lower(slug))
  WHERE slug IS NOT NULL AND status != 'deleted';

-- compat: online CONCURRENTLY partial unique index enforcing at most one active pending email invite per (org_id, lower(email))
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_org_invitations_pending_email
  ON org_invitations(org_id, lower(email))
  WHERE accepted_at IS NULL AND revoked_at IS NULL;

-- compat: read-only postflight verifying both CONCURRENTLY unique indexes exist and are indisvalid=true before recording schema_migrations
DO $$
DECLARE
  missing_or_invalid TEXT;
BEGIN
  SELECT string_agg(req.name, ', ' ORDER BY req.name)
    INTO missing_or_invalid
    FROM (
      VALUES
        ('uq_orgs_slug', 'orgs'::regclass),
        ('uq_org_invitations_pending_email', 'org_invitations'::regclass)
    ) AS req(name, tbl)
    JOIN pg_class t ON t.oid = req.tbl
   WHERE NOT EXISTS (
     SELECT 1
       FROM pg_class c
       JOIN pg_index i ON i.indexrelid = c.oid
      WHERE c.relname = req.name
        AND c.relnamespace = t.relnamespace
        AND c.relkind = 'i'
        AND i.indrelid = req.tbl
        AND i.indisvalid
        AND i.indisready
        AND i.indislive
        AND i.indisunique
   );
  IF missing_or_invalid IS NOT NULL THEN
    RAISE EXCEPTION '20261210002000 fail-loud: required CONCURRENTLY unique index(es) missing or invalid (%). Runbook: DROP INDEX CONCURRENTLY <name>; then re-run migrate.', missing_or_invalid;
  END IF;
END $$;
