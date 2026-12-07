-- Rollback for 0360_agent_audit_privacy_guard_sentinels.sql (OCV5-925)
-- Restores the 0254_agent_audit_error_msg version of agent_audit_privacy_guard()
-- in-place without dropping the function or trigger.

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
      WHEN COALESCE(NEW.error_msg, '') ~* 'unknown skill' THEN 'unknown_skill'
      WHEN COALESCE(NEW.error_msg, '') ~* 'command not found|not recognized as (an internal|a) command' THEN 'command_not_found'
      WHEN COALESCE(NEW.error_msg, '') ~* 'cannot execute|not executable' THEN 'not_executable'
      WHEN COALESCE(NEW.error_msg, '') ~* 'old_string.*not found|string to replace.*not found|file (was|has been) modified' THEN 'edit_conflict'
      WHEN COALESCE(NEW.error_msg, '') ~* '\mENOENT\M|no such file or directory|cannot find (the )?(file|path)' THEN 'file_not_found'
      WHEN COALESCE(NEW.error_msg, '') ~* '\mEACCES\M|permission denied|operation not permitted' THEN 'permission_denied'
      WHEN COALESCE(NEW.error_msg, '') ~* 'timed? out|timeout|deadline exceeded' THEN 'timeout'
      WHEN COALESCE(NEW.error_msg, '') ~* '\mabort(ed)?\M|cancelled|canceled' THEN 'cancelled'
      WHEN COALESCE(NEW.error_msg, '') ~* 'too many requests|rate.?limit|http[[:space:]]*429|status[[:space:]]*429' THEN 'rate_limited'
      WHEN COALESCE(NEW.error_msg, '') ~* 'service unavailable|bad gateway|http[[:space:]]*50[23]|status[[:space:]]*50[23]' THEN 'service_unavailable'
      WHEN COALESCE(NEW.error_msg, '') ~* '\mECONN(REFUSED|RESET|ABORTED)\M|\mENOTFOUND\M|network error|fetch failed|socket hang up|\mDNS\M' THEN 'network_error'
      WHEN COALESCE(NEW.error_msg, '') ~* 'validation|invalid (input|argument|request)|schema error|bad request' THEN 'validation_error'
      WHEN btrim(COALESCE(NEW.error_msg, '')) = '' THEN 'empty_output'
      WHEN COALESCE(NEW.error_msg, '') ~* '^No task found with ID:' THEN 'task_not_found'
      WHEN COALESCE(NEW.error_msg, '') ~* 'task (already )?(killed|exited|gone)' THEN 'task_dead'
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

  v_msg := regexp_replace(v_msg, '/home/[^/[:space:]]+', '/home/[user]', 'g');

  IF v_msg = '' THEN
    v_msg := 'tool_failed:empty_output';
    IF v_reason IS NULL THEN
      v_reason := 'empty';
    END IF;
  ELSIF v_secret THEN
    v_msg := 'tool_failed:redacted_output';
    v_reason := 'secret_pattern';
  ELSIF v_msg !~* '^(tool_failed:(empty_output|redacted_output))$'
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
