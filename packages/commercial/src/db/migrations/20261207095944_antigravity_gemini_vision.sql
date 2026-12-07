-- order-dependency: 0352_commercial_sites_overhaul_p0_p2
-- OCV5-965: Enable capability_profile.supports_vision on active Antigravity Gemini & Orchestrator
-- catalog entries (both local and remote_pool) via the append-only staged->retire->active state
-- machine while preserving placement, pool_auto_disabled, and model_aliases.
-- Excludes text-only OSS entries (e.g. antigravity-gpt-oss-120b).
-- compat: version-switches active Antigravity Gemini/Orchestrator model_catalog rows to set capability_profile.supports_vision=true while preserving placement, pool_auto_disabled, and model_aliases; pre-migration binaries read supports_vision as a standard boolean field and rollback remains fully compatible.
DO $$
DECLARE
  rec RECORD;
  v_new_entry BIGINT;
  v_next_profile JSONB;
BEGIN
  FOR rec IN
    SELECT entry_id,
           model_id,
           engine,
           provider_id,
           upstream_model_id,
           context_window,
           capability_profile,
           capability_schema_version,
           placement,
           pool_auto_disabled,
           updated_by
      FROM model_catalog
     WHERE engine = 'antigravity'
       AND state = 'active'
       AND (
         model_id LIKE 'antigravity-gemini-%'
         OR model_id LIKE 'antigravity-orchestrator-%'
       )
       AND COALESCE((capability_profile ->> 'supports_vision')::boolean, FALSE) IS FALSE
     ORDER BY entry_id ASC
     FOR UPDATE
  LOOP
    IF EXISTS (
      SELECT 1
        FROM model_catalog s
       WHERE s.model_id = rec.model_id
         AND s.state = 'staged'
    ) THEN
      CONTINUE;
    END IF;

    v_next_profile := jsonb_set(rec.capability_profile, '{supports_vision}', 'true'::jsonb, TRUE);

    UPDATE model_catalog
       SET state = 'disabled'
     WHERE entry_id = rec.entry_id;

    INSERT INTO model_catalog (
      model_id,
      engine,
      provider_id,
      upstream_model_id,
      context_window,
      capability_profile,
      capability_schema_version,
      state,
      placement,
      pool_auto_disabled,
      updated_by
    ) VALUES (
      rec.model_id,
      rec.engine,
      rec.provider_id,
      rec.upstream_model_id,
      rec.context_window,
      v_next_profile,
      rec.capability_schema_version,
      'staged',
      rec.placement,
      rec.pool_auto_disabled,
      rec.updated_by
    ) RETURNING entry_id INTO v_new_entry;

    UPDATE model_aliases
       SET entry_id = v_new_entry
     WHERE entry_id = rec.entry_id;

    UPDATE model_catalog
       SET state = 'retired'
     WHERE entry_id = rec.entry_id;

    UPDATE model_catalog
       SET state = 'active'
     WHERE entry_id = v_new_entry;
  END LOOP;
END $$;
