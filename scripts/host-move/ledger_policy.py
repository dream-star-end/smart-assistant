"""Offline selfhost runtime must be inhibited and unable to modify the ledger."""
# Reject a restore retaining the original ACLs or a proxy role which can SET ROLE.
# has_table_privilege does not cover column-level DML. Keep an inert NOLOGIN
# principal and a dedicated trusted ledger owner; never try to fix foreign grants.
RESTRICTED = """
SELECT EXISTS (
  SELECT FROM pg_roles a WHERE a.rolname='oc_v5_selfhost'
    AND NOT (a.rolcanlogin OR a.rolsuper OR a.rolcreaterole OR a.rolcreatedb
             OR a.rolreplication OR a.rolbypassrls)
    AND NOT EXISTS(SELECT FROM pg_auth_members WHERE member=a.oid OR roleid=a.oid)
    AND NOT EXISTS(SELECT FROM pg_database WHERE datdba=a.oid)
    AND has_function_privilege(a.oid,'pg_catalog.pg_control_system()','EXECUTE')
    AND has_schema_privilege(a.oid,'public','USAGE')
    AND has_table_privilege(a.oid,'public.compute_hosts','SELECT')
    AND (SELECT count(*)=2 FROM pg_class c WHERE c.relnamespace='public'::regnamespace
      AND c.relname IN ('v5_move_bindings','v5_move_batches') AND c.relkind='r'
      AND NOT c.relrowsecurity AND NOT c.relispartition AND c.relpersistence='p'
      AND c.relowner=(SELECT oid FROM pg_roles WHERE rolname=current_user)
      AND NOT has_table_privilege(a.oid,c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      AND NOT has_any_column_privilege(a.oid,c.oid,'INSERT,UPDATE,REFERENCES')
      AND NOT has_table_privilege(a.oid,c.oid,'SELECT WITH GRANT OPTION')
      AND NOT has_any_column_privilege(a.oid,c.oid,'SELECT WITH GRANT OPTION')
      AND NOT EXISTS (SELECT FROM aclexplode(c.relacl) x
                      WHERE x.grantee<>c.relowner AND (x.grantee<>a.oid OR x.privilege_type<>'SELECT'))
      AND NOT EXISTS (SELECT FROM pg_attribute t WHERE t.attrelid=c.oid AND t.attacl IS NOT NULL))
)
"""
