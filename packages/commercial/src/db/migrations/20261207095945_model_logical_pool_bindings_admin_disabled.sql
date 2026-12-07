-- lock-timeout: 5s
-- order-dependency: 0350_commercial_three_layer_pool_unification
-- OCV5-1005: Distinguish explicit admin disables on model_logical_pool_bindings from
-- transient catalog / remote-pool auto-disables so catalog recovery restores enabled=TRUE
-- without overriding intentional admin PUT disables.
ALTER TABLE model_logical_pool_bindings
  ADD COLUMN IF NOT EXISTS admin_disabled BOOLEAN NOT NULL DEFAULT FALSE;
