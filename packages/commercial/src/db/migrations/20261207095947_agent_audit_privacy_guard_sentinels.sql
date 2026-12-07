-- order-dependency: 20261207095946_user_remote_mcp_servers
-- OCV5-925 / OCV5-1028: Allow only the closed set of privacy-safe constant
-- sentinels produced by packages/protocol/src/toolFailureAudit.ts (plus
-- strictly bounded POSIX non-zero exit codes tool_failed:bash_exit_code:1..255
-- and the exact zero-parameter legacy constant 'command not found') in
-- agent_audit_privacy_guard().
-- Zero free-text pass-through: any other message (including free-text errors
-- containing customer PII such as 'permission denied for alice@example.com' or
-- arbitrary tool_failed:* identifiers such as 'tool_failed:other:customer_12345')
-- is NEVER persisted verbatim — recognized templates are normalized to their
-- closed constant sentinel and all other inputs become tool_failed:redacted_output.
-- Purely online-compatible function replacement (zero DROP / table locks).

-- compat: updates agent_audit_privacy_guard() to enforce zero free-text pass-through on both success (always clears error_msg to NULL and strips input_preview/redacted_reason) and failure rows (closed exact allowlist of constant tool_failed:* sentinels, bounded tool_failed:bash_exit_code:1..255, and exact 'command not found' constant; recognized free-text templates normalize to constant sentinels and secrets/unknowns redact fail-closed); old reads/writes and existing columns/constraints are unaffected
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
    NEW.input_meta := v_meta - 'input_preview' - 'redacted_reason';
    NEW.error_msg := NULL;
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
        OR COALESCE(NEW.error_msg, '') ~ '^tool_failed:(not_executable|bash_exit_code:126)$' THEN 'not_executable'
      WHEN COALESCE(NEW.error_msg, '') ~* 'old_string.*not found|string to replace.*not found|file (was|has been) modified'
        OR COALESCE(NEW.error_msg, '') ~ '^tool_failed:(edit_conflict|edit_file_unread)$' THEN 'edit_conflict'
      WHEN COALESCE(NEW.error_msg, '') ~* '\mENOENT\M|no such file or directory|cannot find (the )?(file|path)'
        OR COALESCE(NEW.error_msg, '') = 'tool_failed:file_not_found' THEN 'file_not_found'
      WHEN COALESCE(NEW.error_msg, '') ~* '\mEACCES\M|permission denied|operation not permitted'
        OR COALESCE(NEW.error_msg, '') = 'tool_failed:permission_denied' THEN 'permission_denied'
      WHEN COALESCE(NEW.error_msg, '') ~* 'timed? out|timeout|deadline exceeded|<retrieval_status>timeout</retrieval_status>'
        OR COALESCE(NEW.error_msg, '') = 'tool_failed:timeout' THEN 'timeout'
      WHEN COALESCE(NEW.error_msg, '') ~* '\mabort(ed)?\M|cancelled|canceled'
        OR COALESCE(NEW.error_msg, '') = 'tool_failed:cancelled' THEN 'cancelled'
      WHEN COALESCE(NEW.error_msg, '') ~* 'too many requests|rate.?limit|http[[:space:]]*429|status[[:space:]]*429'
        OR COALESCE(NEW.error_msg, '') ~ '^tool_failed:(rate_limited|delegate_queue_full)$' THEN 'rate_limited'
      WHEN COALESCE(NEW.error_msg, '') ~* 'service unavailable|bad gateway|http[[:space:]]*50[23]|status[[:space:]]*50[23]'
        OR COALESCE(NEW.error_msg, '') ~ '^tool_failed:(service_unavailable|model_catalog_unavailable)$' THEN 'service_unavailable'
      WHEN COALESCE(NEW.error_msg, '') ~* '\mECONN(REFUSED|RESET|ABORTED)\M|\mENOTFOUND\M|network error|fetch failed|socket hang up|\mDNS\M'
        OR COALESCE(NEW.error_msg, '') = 'tool_failed:network_error' THEN 'network_error'
      WHEN COALESCE(NEW.error_msg, '') ~* 'validation|invalid (input|argument|request)|schema error|bad request'
        OR COALESCE(NEW.error_msg, '') ~ '^tool_failed:(validation_error|taskboard_((read|update|create|approve|comment|list)_)?validation_400|taskboard_missing_(expected_version|id)|skill_validation_400|mcp_validation_400|delegate_(model_family_not_allowed|model_invalid|self_not_allowed|unsupported|validation_400)|tool_not_available|grep_invalid_pattern)$' THEN 'validation_error'
      WHEN btrim(COALESCE(NEW.error_msg, ''), E' \t\r\n') = ''
        OR COALESCE(NEW.error_msg, '') = 'tool_failed:empty_output'
        OR COALESCE(NEW.error_msg, '') ~* '^TaskOutput: empty failed output task_id=[^[:space:]]+ engine=(cursor|grok) status=[^[:space:]]+$' THEN 'empty_output'
      WHEN COALESCE(NEW.error_msg, '') ~* '^No task found with ID:|<retrieval_status>not_found</retrieval_status>'
        OR COALESCE(NEW.error_msg, '') = 'tool_failed:task_not_found' THEN 'task_not_found'
      WHEN COALESCE(NEW.error_msg, '') ~* 'task (already )?(killed|exited|gone)|^task [^[:space:]]+ already (completed|failed|killed|error)|<retrieval_status>already_terminal</retrieval_status>'
        OR COALESCE(NEW.error_msg, '') = 'tool_failed:task_dead' THEN 'task_dead'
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

  v_msg := btrim(COALESCE(NEW.error_msg, ''), E' \t\r\n');
  v_secret := v_msg ~* 'BEGIN [A-Z ]*PRIVATE KEY'
           OR v_msg ~* 'BEGIN [A-Z ]+-----'
           OR v_msg ~* 'bearer '
           OR v_msg ~ 'sk-'
           OR v_msg ~ 'xai-'
           OR v_msg ~ 'ghp_'
           OR v_msg ~ 'github_pat_'
           OR v_msg ~ 'xox[baprs]-[A-Za-z0-9-]{10,}'
           OR v_msg ~ 'AKIA[A-Z0-9]{16}'
           OR v_msg ~* 'postgres(ql)?://'
           OR v_msg ~ 'eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+'
           OR v_msg ~* '(password|secret|api[_-]?key|token)[[:space:]]*[:=]'
           OR v_msg ~* 'Authorization:';

  -- Fail-closed zero free-text persistence:
  -- 1. Empty text -> tool_failed:empty_output.
  -- 2. Secret detection runs first -> tool_failed:redacted_output + secret_pattern.
  -- 3. Exact zero-parameter legacy constant 'command not found' -> preserved verbatim.
  -- 4. tool_failed:* values -> must match the closed constant sentinel allowlist or
  --    tool_failed:bash_exit_code:1..255; any other tool_failed:* is redacted.
  -- 5. All other non-sentinel text (e.g. 'permission denied for alice@example.com') is
  --    NEVER persisted verbatim: recognized templates are normalized to constant
  --    sentinels, and unknown text becomes tool_failed:redacted_output.
  IF v_msg = '' THEN
    v_msg := 'tool_failed:empty_output';
    IF v_reason IS NULL THEN
      v_reason := 'empty';
    END IF;
  ELSIF v_secret THEN
    v_msg := 'tool_failed:redacted_output';
    v_reason := 'secret_pattern';
  ELSIF v_msg = 'command not found' THEN
    v_msg := 'command not found';
  ELSIF v_msg ~* '^tool_failed:' THEN
    IF v_msg NOT IN (
      'tool_failed:empty_output',
      'tool_failed:redacted_output',
      'tool_failed:taskboard_read_not_found',
      'tool_failed:taskboard_read_version_conflict_409',
      'tool_failed:taskboard_read_forbidden',
      'tool_failed:taskboard_read_validation_400',
      'tool_failed:taskboard_read_generic',
      'tool_failed:taskboard_update_not_found',
      'tool_failed:taskboard_update_version_conflict_409',
      'tool_failed:taskboard_update_forbidden',
      'tool_failed:taskboard_update_validation_400',
      'tool_failed:taskboard_update_generic',
      'tool_failed:taskboard_create_not_found',
      'tool_failed:taskboard_create_version_conflict_409',
      'tool_failed:taskboard_create_forbidden',
      'tool_failed:taskboard_create_validation_400',
      'tool_failed:taskboard_create_generic',
      'tool_failed:taskboard_approve_not_found',
      'tool_failed:taskboard_approve_version_conflict_409',
      'tool_failed:taskboard_approve_forbidden',
      'tool_failed:taskboard_approve_validation_400',
      'tool_failed:taskboard_approve_generic',
      'tool_failed:taskboard_comment_not_found',
      'tool_failed:taskboard_comment_version_conflict_409',
      'tool_failed:taskboard_comment_forbidden',
      'tool_failed:taskboard_comment_validation_400',
      'tool_failed:taskboard_comment_generic',
      'tool_failed:taskboard_list_not_found',
      'tool_failed:taskboard_list_version_conflict_409',
      'tool_failed:taskboard_list_forbidden',
      'tool_failed:taskboard_list_validation_400',
      'tool_failed:taskboard_list_generic',
      'tool_failed:taskboard_version_conflict_409',
      'tool_failed:taskboard_missing_expected_version',
      'tool_failed:taskboard_missing_id',
      'tool_failed:taskboard_validation_400',
      'tool_failed:skill_not_found',
      'tool_failed:skill_validation_400',
      'tool_failed:container_path_mismatch',
      'tool_failed:delegate_model_family_not_allowed',
      'tool_failed:delegate_model_invalid',
      'tool_failed:model_catalog_unavailable',
      'tool_failed:delegate_self_not_allowed',
      'tool_failed:delegate_unsupported',
      'tool_failed:delegate_queue_full',
      'tool_failed:delegate_validation_400',
      'tool_failed:tool_not_available',
      'tool_failed:mcp_validation_400',
      'tool_failed:mcp_spawn_error',
      'tool_failed:task_not_found',
      'tool_failed:task_dead',
      'tool_failed:grep_invalid_pattern',
      'tool_failed:grep_no_matches',
      'tool_failed:file_not_found',
      'tool_failed:file_is_directory',
      'tool_failed:file_not_a_directory',
      'tool_failed:edit_file_unread',
      'tool_failed:edit_conflict',
      'tool_failed:command_not_found',
      'tool_failed:not_executable',
      'tool_failed:permission_denied',
      'tool_failed:timeout',
      'tool_failed:cancelled',
      'tool_failed:rate_limited',
      'tool_failed:service_unavailable',
      'tool_failed:network_error',
      'tool_failed:validation_error'
    )
      AND v_msg !~ '^tool_failed:bash_exit_code:([1-9][0-9]?|1[0-9]{2}|2[0-4][0-9]|25[0-5])$'
    THEN
      v_msg := 'tool_failed:redacted_output';
      IF v_reason IS NULL THEN
        v_reason := 'unmatched_template';
      END IF;
    END IF;
  ELSE
    v_msg := CASE
      WHEN v_msg ~* 'unknown skill' THEN 'tool_failed:skill_not_found'
      WHEN v_msg ~* 'command not found|not recognized as (an internal|a) command' THEN 'tool_failed:command_not_found'
      WHEN v_msg ~* 'cannot execute|not executable' THEN 'tool_failed:not_executable'
      WHEN v_msg ~* 'old_string.*not found|string to replace.*not found|file (was|has been) modified' THEN 'tool_failed:edit_conflict'
      WHEN v_msg ~* '\mENOENT\M|no such file or directory|cannot find (the )?(file|path)' THEN 'tool_failed:file_not_found'
      WHEN v_msg ~* '\mEACCES\M|permission denied|operation not permitted' THEN 'tool_failed:permission_denied'
      WHEN v_msg ~* 'timed? out|timeout|deadline exceeded|<retrieval_status>timeout</retrieval_status>' THEN 'tool_failed:timeout'
      WHEN v_msg ~* '\mabort(ed)?\M|cancelled|canceled' THEN 'tool_failed:cancelled'
      WHEN v_msg ~* 'too many requests|rate.?limit|http[[:space:]]*429|status[[:space:]]*429' THEN 'tool_failed:rate_limited'
      WHEN v_msg ~* 'service unavailable|bad gateway|http[[:space:]]*50[23]|status[[:space:]]*50[23]' THEN 'tool_failed:service_unavailable'
      WHEN v_msg ~* '\mECONN(REFUSED|RESET|ABORTED)\M|\mENOTFOUND\M|network error|fetch failed|socket hang up|\mDNS\M' THEN 'tool_failed:network_error'
      WHEN v_msg ~* 'validation|invalid (input|argument|request)|schema error|bad request' THEN 'tool_failed:validation_error'
      WHEN v_msg ~* '^No task found with ID: [^[:space:]]+|<retrieval_status>not_found</retrieval_status>' THEN 'tool_failed:task_not_found'
      WHEN v_msg ~* '^task [^[:space:]]+ already (completed|failed|killed|error)|<retrieval_status>already_terminal</retrieval_status>' THEN 'tool_failed:task_dead'
      WHEN v_msg ~* '^TaskOutput: empty failed output task_id=[^[:space:]]+ engine=(cursor|grok) status=[^[:space:]]+$' THEN 'tool_failed:empty_output'
      ELSE 'tool_failed:redacted_output'
    END;
    IF v_msg = 'tool_failed:redacted_output' AND v_reason IS NULL THEN
      v_reason := 'unmatched_template';
    END IF;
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
