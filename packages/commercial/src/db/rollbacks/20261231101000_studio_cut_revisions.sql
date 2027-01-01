-- Additive rollback: keep user-owned snapshots. Older readers ignore the new table.
-- Do not run a down migration that destroys the only copy of a saved edit.
SELECT 1;
