-- no-transaction
-- order-dependency: none
-- lock-timeout: 15s
-- statement-timeout: 300s
-- app-grant-table: org_teams
-- app-grant-table: org_team_members
-- app-grant-table: org_invite_links
-- app-grant-table: org_audit_events
-- app-grant-sequence: org_teams_id_seq
-- app-grant-sequence: org_invite_links_id_seq
-- app-grant-sequence: org_audit_events_id_seq
-- OCV5-1176: Additive Expand-Contract DDL for org teams, invite links & audit events (zero ALTER..DROP, partial-apply convergent).

-- compat: read-only preflight before DDL; reports duplicate invite group count & invalid pre-existing CONCURRENTLY indexes (zero PII)
DO $$
DECLARE
  dup_group_count BIGINT;
  bad_idx TEXT;
BEGIN
  SELECT count(*) INTO dup_group_count
    FROM (SELECT 1 FROM org_invitations WHERE accepted_at IS NULL AND revoked_at IS NULL GROUP BY org_id, lower(email) HAVING count(*) > 1) d;
  IF dup_group_count > 0 THEN
    RAISE EXCEPTION '20261210002000 fail-loud: found % duplicate pending invitation group(s) requiring manual operator resolution (no auto-revoke; PII omitted).', dup_group_count;
  END IF;
  SELECT string_agg(r.n, ', ' ORDER BY r.n) INTO bad_idx
    FROM (VALUES
      ('uq_orgs_slug', 'orgs'::regclass, '^CREATE UNIQUE INDEX uq_orgs_slug ON [^ ]+ USING btree \(lower\(slug\)\) WHERE \(\(slug IS NOT NULL\) AND \(status <> ''deleted''(::text)?\)\)$'),
      ('uq_org_invitations_pending_email', 'org_invitations'::regclass, '^CREATE UNIQUE INDEX uq_org_invitations_pending_email ON [^ ]+ USING btree \(org_id, lower\(email\)\) WHERE \(\(accepted_at IS NULL\) AND \(revoked_at IS NULL\)\)$')
    ) AS r(n, tbl, re)
    JOIN pg_class t ON t.oid = r.tbl
    JOIN pg_class c ON c.relname = r.n AND c.relnamespace = t.relnamespace
    LEFT JOIN pg_index i ON i.indexrelid = c.oid
   WHERE c.relkind <> 'i' OR i.indrelid <> r.tbl OR NOT i.indisvalid OR NOT i.indisready OR NOT i.indislive OR NOT i.indisunique OR pg_get_indexdef(c.oid) !~ r.re;
  IF bad_idx IS NOT NULL THEN
    RAISE EXCEPTION '20261210002000 fail-loud: invalid/mismatched index(es): %', bad_idx;
  END IF;
END $$;

-- compat: batched metadata-only column additions on orgs (PG11+ catalog-only)
ALTER TABLE orgs
  ADD COLUMN IF NOT EXISTS slug TEXT,
  ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS avatar_color TEXT NOT NULL DEFAULT 'terracotta',
  ADD COLUMN IF NOT EXISTS default_member_monthly_budget BIGINT,
  ADD COLUMN IF NOT EXISTS default_billing_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS allowed_email_domains TEXT[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN IF NOT EXISTS allow_member_directory BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS low_balance_threshold BIGINT NOT NULL DEFAULT 10000,
  ADD COLUMN IF NOT EXISTS settings_version BIGINT NOT NULL DEFAULT 1;

-- compat: attach NOT VALID CHECK constraints on orgs
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orgs_description_len_chk' AND conrelid = 'orgs'::regclass) THEN
    ALTER TABLE orgs ADD CONSTRAINT orgs_description_len_chk CHECK (char_length(description) <= 500) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orgs_avatar_color_chk' AND conrelid = 'orgs'::regclass) THEN
    ALTER TABLE orgs ADD CONSTRAINT orgs_avatar_color_chk CHECK (avatar_color IN ('terracotta','ink','forest','ocean','amber','plum')) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orgs_default_member_monthly_budget_chk' AND conrelid = 'orgs'::regclass) THEN
    ALTER TABLE orgs ADD CONSTRAINT orgs_default_member_monthly_budget_chk CHECK (default_member_monthly_budget IS NULL OR default_member_monthly_budget > 0) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orgs_low_balance_threshold_chk' AND conrelid = 'orgs'::regclass) THEN
    ALTER TABLE orgs ADD CONSTRAINT orgs_low_balance_threshold_chk CHECK (low_balance_threshold >= 0) NOT VALID;
  END IF;
END $$;

-- compat: online validation of orgs_description_len_chk
ALTER TABLE orgs VALIDATE CONSTRAINT orgs_description_len_chk;
-- compat: online validation of orgs_avatar_color_chk
ALTER TABLE orgs VALIDATE CONSTRAINT orgs_avatar_color_chk;
-- compat: online validation of orgs_default_member_monthly_budget_chk
ALTER TABLE orgs VALIDATE CONSTRAINT orgs_default_member_monthly_budget_chk;
-- compat: online validation of orgs_low_balance_threshold_chk
ALTER TABLE orgs VALIDATE CONSTRAINT orgs_low_balance_threshold_chk;

-- compat: additive table org_teams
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
  UNIQUE (org_id, slug)
);

-- compat: online CONCURRENTLY unique index for composite FK target org_teams(org_id, id)
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS org_teams_org_id_id_key ON org_teams(org_id, id);

-- compat: promote CONCURRENTLY index to UNIQUE(org_id, id) constraint if missing (converges v1 partial apply)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'org_teams'::regclass AND contype = 'u' AND pg_get_constraintdef(oid) = 'UNIQUE (org_id, id)') THEN
    ALTER TABLE org_teams ADD CONSTRAINT org_teams_org_id_id_key UNIQUE USING INDEX org_teams_org_id_id_key;
  END IF;
END $$;

-- compat: additive table org_team_members
CREATE TABLE IF NOT EXISTS org_team_members (
  team_id BIGINT NOT NULL,
  org_id BIGINT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  team_role TEXT NOT NULL DEFAULT 'member' CHECK (team_role IN ('lead','member')),
  added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (team_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_org_team_members_org_user ON org_team_members(org_id, user_id);
CREATE INDEX IF NOT EXISTS idx_org_team_members_org_team ON org_team_members(org_id, team_id);

-- compat: additive nullable team_id on org_invitations
ALTER TABLE org_invitations ADD COLUMN IF NOT EXISTS team_id BIGINT;

-- compat: additive table org_invite_links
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
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_org_invite_links_org ON org_invite_links(org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_org_invite_links_org_team ON org_invite_links(org_id, team_id) WHERE team_id IS NOT NULL;

-- compat: additive table org_audit_events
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
CREATE INDEX IF NOT EXISTS idx_org_audit_events_org_time ON org_audit_events(org_id, created_at DESC, id DESC);

-- compat: read-only cross-org data check + NOT VALID composite tenant FKs + SHARE UPDATE EXCLUSIVE validation (conjunctive; zero ALTER..DROP)
DO $$
DECLARE
  bad_rows BIGINT;
BEGIN
  SELECT (
    (SELECT count(*) FROM org_team_members tm LEFT JOIN org_teams t ON t.org_id = tm.org_id AND t.id = tm.team_id WHERE t.id IS NULL) +
    (SELECT count(*) FROM org_team_members tm LEFT JOIN org_memberships m ON m.org_id = tm.org_id AND m.user_id = tm.user_id WHERE m.user_id IS NULL) +
    (SELECT count(*) FROM org_invitations i LEFT JOIN org_teams t ON t.org_id = i.org_id AND t.id = i.team_id WHERE i.team_id IS NOT NULL AND t.id IS NULL) +
    (SELECT count(*) FROM org_invite_links l LEFT JOIN org_teams t ON t.org_id = l.org_id AND t.id = l.team_id WHERE l.team_id IS NOT NULL AND t.id IS NULL)
  ) INTO bad_rows;
  IF bad_rows > 0 THEN
    RAISE EXCEPTION '20261210002000 fail-loud: % cross-org team/member row(s) detected (no auto-delete; PII omitted).', bad_rows;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'org_team_members'::regclass AND contype = 'f' AND confrelid = 'org_teams'::regclass AND array_length(conkey, 1) = 2) THEN
    ALTER TABLE org_team_members ADD CONSTRAINT org_team_members_org_team_fkey FOREIGN KEY (org_id, team_id) REFERENCES org_teams(org_id, id) ON DELETE CASCADE NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'org_team_members'::regclass AND contype = 'f' AND confrelid = 'org_memberships'::regclass AND array_length(conkey, 1) = 2) THEN
    ALTER TABLE org_team_members ADD CONSTRAINT org_team_members_org_user_fkey FOREIGN KEY (org_id, user_id) REFERENCES org_memberships(org_id, user_id) ON DELETE CASCADE NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'org_invitations'::regclass AND contype = 'f' AND confrelid = 'org_teams'::regclass AND array_length(conkey, 1) = 2) THEN
    ALTER TABLE org_invitations ADD CONSTRAINT org_invitations_org_team_fkey FOREIGN KEY (org_id, team_id) REFERENCES org_teams(org_id, id) ON DELETE SET NULL (team_id) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'org_invite_links'::regclass AND contype = 'f' AND confrelid = 'org_teams'::regclass AND array_length(conkey, 1) = 2) THEN
    ALTER TABLE org_invite_links ADD CONSTRAINT org_invite_links_org_team_fkey FOREIGN KEY (org_id, team_id) REFERENCES org_teams(org_id, id) ON DELETE SET NULL (team_id) NOT VALID;
  END IF;
END $$;

-- compat: online validation of composite tenant FKs
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'org_team_members'::regclass AND conname = 'org_team_members_org_team_fkey' AND NOT convalidated) THEN
    ALTER TABLE org_team_members VALIDATE CONSTRAINT org_team_members_org_team_fkey;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'org_team_members'::regclass AND conname = 'org_team_members_org_user_fkey' AND NOT convalidated) THEN
    ALTER TABLE org_team_members VALIDATE CONSTRAINT org_team_members_org_user_fkey;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'org_invitations'::regclass AND conname = 'org_invitations_org_team_fkey' AND NOT convalidated) THEN
    ALTER TABLE org_invitations VALIDATE CONSTRAINT org_invitations_org_team_fkey;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'org_invite_links'::regclass AND conname = 'org_invite_links_org_team_fkey' AND NOT convalidated) THEN
    ALTER TABLE org_invite_links VALIDATE CONSTRAINT org_invite_links_org_team_fkey;
  END IF;
END $$;

-- compat: pre-index duplicate slug/invite count guard (zero PII)
DO $$
DECLARE
  ds BIGINT;
  di BIGINT;
BEGIN
  SELECT count(*) INTO ds FROM (SELECT 1 FROM orgs WHERE slug IS NOT NULL AND status != 'deleted' GROUP BY lower(slug) HAVING count(*) > 1) s;
  IF ds > 0 THEN RAISE EXCEPTION '20261210002000 fail-loud: % duplicate org slug group(s) (PII omitted).', ds; END IF;
  SELECT count(*) INTO di FROM (SELECT 1 FROM org_invitations WHERE accepted_at IS NULL AND revoked_at IS NULL GROUP BY org_id, lower(email) HAVING count(*) > 1) d;
  IF di > 0 THEN RAISE EXCEPTION '20261210002000 fail-loud: % duplicate pending invite group(s) (PII omitted).', di; END IF;
END $$;

-- compat: online CONCURRENTLY partial unique index on orgs.slug
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_orgs_slug ON orgs(lower(slug)) WHERE slug IS NOT NULL AND status != 'deleted';
-- compat: online CONCURRENTLY partial unique index on pending email invitations
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_org_invitations_pending_email ON org_invitations(org_id, lower(email)) WHERE accepted_at IS NULL AND revoked_at IS NULL;

-- compat: postflight verifying all 5 validated composite tenant constraints and valid CONCURRENTLY indexes before commit
DO $$
DECLARE
  mc TEXT;
  mi TEXT;
BEGIN
  SELECT string_agg(r.l, ', ' ORDER BY r.l) INTO mc FROM (VALUES
    ('org_teams.uq', 'org_teams'::regclass, 0::oid, 'u', '^UNIQUE \(org_id, id\)$'),
    ('org_team_members.fk_team', 'org_team_members'::regclass, 'org_teams'::regclass::oid, 'f', '^FOREIGN KEY \(org_id, team_id\) REFERENCES ([^ .]+\.)?org_teams\(org_id, id\) ON DELETE CASCADE$'),
    ('org_team_members.fk_user', 'org_team_members'::regclass, 'org_memberships'::regclass::oid, 'f', '^FOREIGN KEY \(org_id, user_id\) REFERENCES ([^ .]+\.)?org_memberships\(org_id, user_id\) ON DELETE CASCADE$'),
    ('org_invitations.fk_team', 'org_invitations'::regclass, 'org_teams'::regclass::oid, 'f', '^FOREIGN KEY \(org_id, team_id\) REFERENCES ([^ .]+\.)?org_teams\(org_id, id\) ON DELETE SET NULL \(team_id\)$'),
    ('org_invite_links.fk_team', 'org_invite_links'::regclass, 'org_teams'::regclass::oid, 'f', '^FOREIGN KEY \(org_id, team_id\) REFERENCES ([^ .]+\.)?org_teams\(org_id, id\) ON DELETE SET NULL \(team_id\)$')
  ) AS r(l, tbl, roid, ct, re)
  WHERE NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = r.tbl AND c.confrelid = r.roid AND c.contype = r.ct AND c.convalidated AND pg_get_constraintdef(c.oid) ~ r.re);
  IF mc IS NOT NULL THEN RAISE EXCEPTION '20261210002000 fail-loud: missing validated tenant constraint(s): %', mc; END IF;

  SELECT string_agg(r.n, ', ' ORDER BY r.n) INTO mi FROM (VALUES
    ('uq_orgs_slug', 'orgs'::regclass, '^CREATE UNIQUE INDEX uq_orgs_slug ON [^ ]+ USING btree \(lower\(slug\)\) WHERE \(\(slug IS NOT NULL\) AND \(status <> ''deleted''(::text)?\)\)$'),
    ('uq_org_invitations_pending_email', 'org_invitations'::regclass, '^CREATE UNIQUE INDEX uq_org_invitations_pending_email ON [^ ]+ USING btree \(org_id, lower\(email\)\) WHERE \(\(accepted_at IS NULL\) AND \(revoked_at IS NULL\)\)$')
  ) AS r(n, tbl, re) JOIN pg_class t ON t.oid = r.tbl
  WHERE NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_index i ON i.indexrelid = c.oid WHERE c.relname = r.n AND c.relnamespace = t.relnamespace AND c.relkind = 'i' AND i.indrelid = r.tbl AND i.indisvalid AND i.indisready AND i.indislive AND i.indisunique AND pg_get_indexdef(c.oid) ~ r.re);
  IF mi IS NOT NULL THEN RAISE EXCEPTION '20261210002000 fail-loud: missing/invalid CONCURRENTLY index(es): %', mi; END IF;
END $$;
