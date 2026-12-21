-- Rollback for 20261221071202_verification_matrix_gpt6_luna_validate.sql (OCV5-1502).
-- Roll back 20261221071203 first. Validation itself cannot be un-validated in place;
-- removing the ledger row prepares for rolling back 20261221071201_verification_matrix_gpt6_luna_expand.
BEGIN;
LOCK TABLE schema_migrations IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '20261221071202_verification_matrix_gpt6_luna_validate') THEN
    RAISE EXCEPTION '20261221071202_verification_matrix_gpt6_luna_validate is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM schema_migrations WHERE version > '20261221071202_verification_matrix_gpt6_luna_validate') THEN
    RAISE EXCEPTION 'a later migration is applied; roll that back first';
  END IF;
END $$;

DELETE FROM schema_migrations WHERE version = '20261221071202_verification_matrix_gpt6_luna_validate';
COMMIT;
