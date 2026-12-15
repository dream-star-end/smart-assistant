-- psql -X -v ON_ERROR_STOP=1 -v start='2026-12-14 20:00+08' -v stop='2026-12-14 21:00+08' -f docs/ops/m4-prompt-usage.sql
-- Run on each instance separately. Optional panel_* values are for the same
-- subscription and window; peer_* are the OTHER instance's complete counts.
-- Never add a partial read to the panel numerator or guess cancelled usage.
\if :{?peer_input}
\else
  \set peer_input 0
  \set peer_read 0
  \set peer_output 0
\endif
\if :{?panel_input}
\else
  \set panel_input NULL
  \set panel_read NULL
  \set panel_output NULL
\endif
BEGIN READ ONLY;
SET LOCAL statement_timeout = '12s';
SET LOCAL TIME ZONE 'Asia/Taipei';

WITH calls AS (
  SELECT status = 'success' AND output_tokens > 0 AS complete,
         input_tokens + cache_write_tokens AS fresh, cache_read_tokens AS hits, output_tokens AS out_tok
  FROM usage_records
  WHERE model = 'MiniMax-M4' AND created_at >= :'start'::timestamptz AND created_at < :'stop'::timestamptz
), totals AS (
  SELECT count(*) FILTER (WHERE complete) AS complete_calls,
         coalesce(sum(fresh) FILTER (WHERE complete), 0) AS complete_input,
         coalesce(sum(hits) FILTER (WHERE complete), 0) AS complete_read,
         coalesce(sum(out_tok) FILTER (WHERE complete), 0) AS complete_output,
         count(*) FILTER (WHERE NOT complete) AS incomplete_calls,
         coalesce(sum(fresh + hits) FILTER (WHERE NOT complete), 0) AS incomplete_known_prompt,
         coalesce(sum(hits) FILTER (WHERE NOT complete), 0) AS incomplete_known_read,
         count(*) FILTER (WHERE complete AND hits < 1024 AND fresh >= 100000) AS large_low_hit_calls
  FROM calls
)
SELECT *, round(100.0 * complete_read / nullif(complete_input + complete_read, 0), 2) AS complete_hit_pct,
       nullif(:'panel_input','NULL')::numeric - complete_input - :'peer_input'::numeric AS input_gap,
       nullif(:'panel_read','NULL')::numeric - complete_read - :'peer_read'::numeric AS read_gap,
       nullif(:'panel_output','NULL')::numeric - complete_output - :'peer_output'::numeric AS output_gap
FROM totals;

-- Journal counts by request start (not usage close); time boundaries may differ.
SELECT j.state, j.failure_code, count(*) AS no_usage_rows
FROM request_finalize_journal j
WHERE j.created_at >= :'start'::timestamptz AND j.created_at < :'stop'::timestamptz
  AND j.ctx->>'model' = 'MiniMax-M4'
  AND NOT EXISTS (SELECT 1 FROM usage_records u WHERE u.request_id=j.request_id)
GROUP BY 1,2;

-- Egress 5-min buckets, when rollups are enabled. For each outcome, sum(read)
-- divided by sum(total) gives the weighted hit rate. Unknown: counts only.
SELECT bucket_start, labels->>'kind' AS kind, sum(sample_count) AS streams,
       CASE WHEN labels->>'kind' <> 'unknown' THEN sum(sample_sum) END AS tokens
FROM telemetry_metric_rollups
WHERE metric='m4_prompt_tokens' AND component='egress'
  AND bucket_start >= :'start'::timestamptz AND bucket_start < :'stop'::timestamptz
GROUP BY 1,2 ORDER BY 1,2;
COMMIT;
