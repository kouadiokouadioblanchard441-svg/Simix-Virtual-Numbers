/*
 * Run once in the Supabase SQL editor as the current database owner.
 * Replace the password literal with a new random password before execution.
 * Do not commit or share the edited version; keep it in a password manager.
 *
 * This role intentionally retains BYPASSRLS for compatibility: the current
 * public tables have RLS enabled but no policies. It is still not a superuser
 * and cannot create roles/databases, replicate, or create schema objects.
 */
DO $provision$
DECLARE
  app_password text := 'REPLACE_WITH_A_LONG_RANDOM_PASSWORD';
  migration_role text := current_user;
BEGIN
  IF app_password = 'REPLACE_WITH_A_LONG_RANDOM_PASSWORD' THEN
    RAISE EXCEPTION 'Replace the placeholder password before running this script';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'simix_app') THEN
    EXECUTE format(
      'CREATE ROLE simix_app LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS NOINHERIT CONNECTION LIMIT 20',
      app_password
    );
  ELSE
    EXECUTE format(
      'ALTER ROLE simix_app WITH LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS NOINHERIT CONNECTION LIMIT 20',
      app_password
    );
  END IF;

  EXECUTE format('GRANT CONNECT ON DATABASE %I TO simix_app', current_database());
  EXECUTE 'GRANT USAGE ON SCHEMA public TO simix_app';
  EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO simix_app';
  EXECUTE 'GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO simix_app';

  EXECUTE format(
    'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO simix_app',
    migration_role
  );
  EXECUTE format(
    'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO simix_app',
    migration_role
  );
END
$provision$;

SELECT
  rolname,
  rolsuper,
  rolcreatedb,
  rolcreaterole,
  rolreplication,
  rolbypassrls,
  rolconnlimit
FROM pg_roles
WHERE rolname = 'simix_app';
