-- order-dependency: 0359_user_remote_mcp_servers
-- OCV5-925: Widen agent_audit_privacy_guard() sentinel allowlist to align with
-- packages/protocol/src/toolFailureAudit.ts (^tool_failed:[a-z0-9_]+(:[a-z0-9_.-]+)?$)
-- so privacy-safe constant sentinels (e.g. tool_failed:file_not_found,
-- tool_failed:bash_exit_code:1, tool_failed:taskboard_approve_validation_400,
-- tool_failed:skill_not_found, tool_failed:container_path_mismatch) persist intact
-- instead of being rewritten to tool_failed:redacted_output + unmatched_template.
-- Purely online-compatible function replacement (zero DROP / table locks).

-- compat: widens agent_audit_privacy_guard() error_msg sentinel allowlist to ^tool_failed:[a-z0-9_]+(:[a-z0-9_.-]+)?$ matching toolFailureAudit.ts while keeping v_secret fail-closed redaction first; old reads/writes and existing columns/constraints are unaffected
CREATE OR REPLACE FUNCTION agent_audit_privacy_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_meta JSONB;
  v_error_class TEXT;
  v_reason TEXT;
  v_msg TEXT;
  v_secret BOOLEAN;
BEGIN
  v_meta := CASE
    WHEN jsonb_typeof(NEW.input_meta) = 'object' THEN NEW.input_meta
    ELSE '{}'::jsonb
  END;

  IF NEW.success IS TRUE THEN
    NEW.input_meta := v_meta - 'input_preview';
    RETURN NEW;
  END IF;

  v_error_class := v_meta->>'error_class';
  IF v_error_class IS NULL OR v_error_class NOT IN (
    'unknown_skill', 'command_not_found', 'not_executable', 'file_not_found',
    'permission_denied', 'edit_conflict', 'timeout', 'cancelled',
    'validation_error', 'rate_limited', 'service_unavailable', 'network_error',
    'process_exit', 'other',
    'empty_output', 'task_not_found', 'task_dead'
  ) THEN
    v_error_class := CASE
      WHEN COALESCE(NEW.error_msg, '') ~* 'unknown skill'
        OR COALESCE(NEW.error_msg, '') = 'tool_failed:skill_not_found' THEN 'unknown_skill'
      WHEN COALESCE(NEW.error_msg, '') ~* 'command not found|not recognized as (an internal|a) command'
        OR COALESCE(NEW.error_msg, '') ~ '^tool_failed:(command_not_found|bash_exit_code:127)$' THEN 'command_not_found'
      WHEN COALESCE(NEW.error_msg, '') ~* 'cannot execute|not executable'
        OR COALESCE(NEW.error_msg, '') = 'tool_failed:bash_exit_code:126' THEN 'not_executable'
      WHEN COALESCE(NEW.error_msg, '') ~* 'old_string.*not found|string to replace.*not found|file (was|has been) modified'
        OR COALESCE(NEW.error_msg, '') = 'tool_failed:edit_file_unread' THEN 'edit_conflict'
      WHEN COALESCE(NEW.error_msg, '') ~* '\mENOENT\M|no such file or directory|cannot find (the )?(file|path)'
        OR COALESCE(NEW.error_msg, '') = 'tool_failed:file_not_found' THEN 'file_not_found'
      WHEN COALESCE(NEW.error_msg, '') ~* '\mEACCES\M|permission denied|operation not permitted' THEN 'permission_denied'
      WHEN COALESCE(NEW.error_msg, '') ~* 'timed? out|timeout|deadline exceeded' THEN 'timeout'
      WHEN COALESCE(NEW.error_msg, '') ~* '\mabort(ed)?\M|cancelled|canceled' THEN 'cancelled'
      WHEN COALESCE(NEW.error_msg, '') ~* 'too many requests|rate.?limit|http[[:space:]]*429|status[[:space:]]*429'
        OR COALESCE(NEW.error_msg, '') = 'tool_failed:delegate_queue_full' THEN 'rate_limited'
      WHEN COALESCE(NEW.error_msg, '') ~* 'service unavailable|bad gateway|http[[:space:]]*50[23]|status[[:space:]]*50[23]'
        OR COALESCE(NEW.error_msg, '') = 'tool_failed:model_catalog_unavailable' THEN 'service_unavailable'
      WHEN COALESCE(NEW.error_msg, '') ~* '\mECONN(REFUSED|RESET|ABORTED)\M|\mENOTFOUND\M|network error|fetch failed|socket hang up|\mDNS\M' THEN 'network_error'
      WHEN COALESCE(NEW.error_msg, '') ~* 'validation|invalid (input|argument|request)|schema error|bad request'
        OR COALESCE(NEW.error_msg, '') ~ '^tool_failed:(taskboard_([a-z_]+_)?validation_400|taskboard_missing_(expected_version|id)|skill_validation_400|mcp_validation_400|delegate_(model_family_not_allowed|model_invalid|self_not_allowed|unsupported|validation_400)|tool_not_available|grep_invalid_pattern)$' THEN 'validation_error'
      WHEN btrim(COALESCE(NEW.error_msg, '')) = ''
        OR COALESCE(NEW.error_msg, '') = 'tool_failed:empty_output' THEN 'empty_output'
      WHEN COALESCE(NEW.error_msg, '') ~* '^No task found with ID:'
        OR COALESCE(NEW.error_msg, '') = 'tool_failed:task_not_found' THEN 'task_not_found'
      WHEN COALESCE(NEW.error_msg, '') ~* 'task (already )?(killed|exited|gone)' THEN 'task_dead'
      WHEN COALESCE(NEW.error_msg, '') ~ '^tool_failed:(mcp_spawn_error|bash_exit_code:([1-9][0-9]?|1[0-9]{2}|2[0-4][0-9]|25[0-5]))$' THEN 'process_exit'
      ELSE 'other'
    END;
  END IF;

  v_reason := v_meta->>'redacted_reason';
  IF v_reason IS NULL OR v_reason NOT IN (
    'empty', 'unmatched_template', 'secret_pattern', 'sanitize_uncertain'
  ) THEN
    v_reason := NULL;
  END IF;

  v_msg := btrim(COALESCE(NEW.error_msg, ''));
  v_secret := v_msg ~* 'BEGIN [A-Z ]*PRIVATE KEY'
           OR v_msg ~* 'BEGIN [A-Z ]+-----'
           OR v_msg ~* 'bearer '
           OR v_msg ~ 'sk-'
           OR v_msg ~ 'xai-'
           OR v_msg ~ 'ghp_'
           OR v_msg ~ 'github_pat_'
           OR v_msg ~* 'postgres(ql)?://'
           OR v_msg ~ 'eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+'
           OR v_msg ~* 'password\s*[:=]'
           OR v_msg ~* 'Authorization:';

  -- Fail-closed: home paths are always stripped, then secret detection runs first,
  -- then only privacy-safe constant sentinels or SQL-provable allowlist templates
  -- may persist. Unknown text becomes the redacted sentinel — never raw dump.
  v_msg := regexp_replace(v_msg, '/home/[^/[:space:]]+', '/home/[user]', 'g');

  IF v_msg = '' THEN
    v_msg := 'tool_failed:empty_output';
    IF v_reason IS NULL THEN
      v_reason := 'empty';
    END IF;
  ELSIF v_secret THEN
    v_msg := 'tool_failed:redacted_output';
    v_reason := 'secret_pattern';
  ELSIF v_msg !~ '^tool_failed:[a-z0-9_]+(:[a-z0-9_.-]+)?$'
    AND v_msg !~* 'unknown skill'
    AND v_msg !~* 'command not found|not recognized as (an internal|a) command'
    AND v_msg !~* 'cannot execute|not executable'
    AND v_msg !~* 'old_string.*not found|string to replace.*not found|file (was|has been) modified'
    AND v_msg !~* '\mENOENT\M|no such file or directory|cannot find (the )?(file|path)'
    AND v_msg !~* '\mEACCES\M|permission denied|operation not permitted'
    AND v_msg !~* 'timed? out|timeout|deadline exceeded'
    AND v_msg !~* '\mabort(ed)?\M|cancelled|canceled'
    AND v_msg !~* 'too many requests|rate.?limit|http[[:space:]]*429|status[[:space:]]*429'
    AND v_msg !~* 'service unavailable|bad gateway|http[[:space:]]*50[23]'
    AND v_msg !~* '\mECONN(REFUSED|RESET|ABORTED)\M|\mENOTFOUND\M|network error|fetch failed|socket hang up|\mDNS\M'
    AND v_msg !~* 'validation|invalid (input|argument|request)|schema error|bad request'
    AND v_msg !~* '^No task found with ID: [^[:space:]]+'
    AND v_msg !~* '^task [^[:space:]]+ already (completed|failed|killed|error)'
    AND v_msg !~* '^TaskOutput: empty failed output task_id=[^[:space:]]+ engine=(cursor|grok) status=[^[:space:]]+$'
    AND v_msg !~* '<retrieval_status>(not_found|already_terminal|timeout)</retrieval_status>'
  THEN
    v_msg := 'tool_failed:redacted_output';
    IF v_reason IS NULL THEN
      v_reason := 'unmatched_template';
    END IF;
  ELSIF char_length(v_msg) > 240 THEN
    v_msg := left(v_msg, 240);
  END IF;

  NEW.input_meta := (v_meta - 'input_preview' - 'redacted_reason')
    || jsonb_build_object('error_class', v_error_class);
  IF v_reason IS NOT NULL THEN
    NEW.input_meta := NEW.input_meta || jsonb_build_object('redacted_reason', v_reason);
  END IF;
  NEW.error_msg := v_msg;
  RETURN NEW;
END
$$;
