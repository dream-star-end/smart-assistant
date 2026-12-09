-- order-dependency: none
-- 20261208160001_tape_payload_compression_and_tier.sql — Tape payload compression and cold CAS tiering columns (OCV5-1145).
-- Safe additive DDL only (instant metadata-only ADD COLUMN with constant DEFAULT on PG 11+).

ALTER TABLE client_session_turn_tape_records
  ADD COLUMN IF NOT EXISTS payload_encoding TEXT NOT NULL DEFAULT 'raw';

ALTER TABLE client_session_turn_tape_records
  ADD COLUMN IF NOT EXISTS visible_payload_encoding TEXT NOT NULL DEFAULT 'raw';

ALTER TABLE client_session_turn_tape_records
  ADD COLUMN IF NOT EXISTS cold_blob_ref TEXT;
