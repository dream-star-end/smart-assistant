-- no-transaction
-- order-dependency: 20261210002000_org_workspace_teams_governance
-- lock-timeout: 15s
-- statement-timeout: 300s
-- OCV5-1176 (part 2/2): NOT VALID composite tenant FKs + online validation, duplicate
-- guards, CONCURRENTLY unique indexes and postflight verification. Continues part 1/2
-- (20261210002000); idempotent, fail-loud, zero drop, PII-free.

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
