# Databases and Windows Auth

## Server setup account

Start `Valvra.Setup.exe` on the IIS server as the Windows identity authorized for schema maintenance. Its name is shown before setup. SQL Server uses Integrated Security. PostgreSQL requires TLS with a trusted matching certificate and SSPI/GSS mapping for the operator. Set `VALVRA_SETUP_PGUSER` in the launching shell if the operator maps to a different PostgreSQL role. Provision the separate PostgreSQL runtime login before installation. On an upgrade with an implicit PostgreSQL runtime username, set `VALVRA_SETUP_PG_RUNTIME` to the service's mapped role.

For a new site, the executable supports two dedicated databases on one SQL Server instance or PostgreSQL server. It can use empty databases or create missing ones when the operator has database creation rights. The operator needs schema and grant rights in each target. SQL Server additionally requires permission to create the Windows login if it does not yet exist. Setup grants table-level runtime rights in the vault and SELECT/INSERT on audit. On PostgreSQL the audit grants apply directly to the runtime login within that database. The web wizard then verifies the effective runtime permissions and the directory settings.

For an existing site, setup reads `installation.bin` on the original Windows server and uses only the vault target and connection options. It authenticates the operator separately, checks that the installed migration history matches the package and applies pending migrations. It reapplies SELECT, INSERT, UPDATE and DELETE on the mapped vault tables to the runtime account, including new tables; a retry can therefore repair an interrupted grant step. SQL Server requires an existing database user mapped to the runtime login. The audit database is preserved during this upgrade.

## Connection model

Windows SSO identifies the web user. Database operations run as **the service's Windows identity**, rather than the web user. User permissions are always determined in Valvra. Kerberos delegation of users to the database is neither required nor configured.

For MSSQL, use `Integrated Security=true;Encrypt=true;TrustServerCertificate=false`. Run the IIS pool as a domain identity, preferably dMSA or gMSA. SQL Server must recognize the account, and the database certificate must be trusted and match the server's DNS name. Never connect as a SQL Server administrator during normal operation.

Setup provides **Advanced connection options** for each database connection:

- **Trust server certificate** (SQL Server only, off by default): sets `TrustServerCertificate=true`. Encryption remains mandatory, but certificate chain and hostname validation are bypassed. Enable only when deliberately accepting this risk for a server you trust, for example one using SQL Server's generated certificate. Trusting the internal CA and configuring a matching server certificate remains the preferred configuration.
- **MultiSubnetFailover** (SQL Server only, off by default): enables parallel TCP connection attempts for Always On listeners and failover cluster instances. Use the listener endpoint supplied by your DBA.
- **Connection timeout**: 1–120 seconds, default 10. This controls connection establishment, not query execution time.

The wizard checks that each temporary schema account targets the same provider, server, database, PostgreSQL port and SQL Server certificate and failover options as the runtime connection. Database connection tests and temporary provisioning logins use fresh, unpooled connections. A shared audit reader inherits the writer's options. A separate reader has its own settings.

dMSA was introduced in **Windows Server 2025** and requires the Windows/AD environment to be prepared for this account type and the IIS host to be authorized to use the account. Follow Microsoft's [dMSA instructions](https://learn.microsoft.com/en-us/windows-server/identity/ad-ds/manage/delegated-managed-service-accounts/delegated-managed-service-accounts-overview) before installing Valvra. `Install-Iis.ps1` uses an empty password for managed service accounts whose names end in `$`; the script does not create dMSA in AD or configure its Windows policy. Verify IIS sign-in, SQL Integrated Security and the HTTP SPN with the AD/DBA administrator. Operation with an actual dMSA account has not yet been verified in the project's test environment.

For PostgreSQL, supply a network hostname or IP address and the port. The certificate must match every configured host. Valvra uses `SSL Mode=VerifyFull` and disables [Npgsql's preference for GSS session encryption](https://www.npgsql.org/doc/security.html) so certificate-verified TLS is always used. SSPI/GSSAPI authentication still works inside TLS. The application uses the `public` schema. Restrict permission to create objects there to trusted schema administrators.

Windows authentication requires Kerberos or SSPI and a matching role mapping in `pg_hba.conf`. Password authentication requires a username and password. Prefer SCRAM-SHA-256. A server rule that accepts the connection without authenticating the client will fail. Valvra applies this policy to existing protected settings in memory on startup. Before upgrading, verify the host certificates, authentication rules and [audit role permissions](AUDIT.md#one-service-account-two-databases) for every runtime login.

## Vault database runtime permissions

The runtime identity needs SELECT, INSERT, UPDATE and DELETE on Valvra's application tables and SELECT on `__EFMigrationsHistory`. Only the migration account may write to the history table. Use a runtime identity without ownership, administrative rights or schema modification rights. Create the schema using the migration account first. On SQL Server, run the following after creating the login and database user in the dedicated Valvra database.

```sql
USE [Valvra];
CREATE ROLE valvra_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON SCHEMA::dbo TO valvra_runtime;
DENY INSERT, UPDATE, DELETE ON OBJECT::dbo.[__EFMigrationsHistory] TO valvra_runtime;
ALTER ROLE valvra_runtime ADD MEMBER [EXAMPLE\svcValvra$];
```

For an existing SQL Server role with the schema-wide grant, apply the same `DENY` to the history table. Revoke any explicit column-level UPDATE grants on this table from the account and its roles, since column grants can override a table-level denial. TRUNCATE requires ALTER on the table.

For PostgreSQL, run the following after applying migrations and creating the `valvra_runtime` role.

```sql
GRANT CONNECT ON DATABASE valvra TO valvra_runtime;
GRANT USAGE ON SCHEMA public TO valvra_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
    public."Groups", public."Resources", public."Grants", public."Exclusions",
    public."Owners", public."Secrets", public."SecretVersions", public."Licenses",
    public."LicenseVersions", public."Assignments", public."Audit" TO valvra_runtime;
GRANT SELECT ON TABLE public."__EFMigrationsHistory" TO valvra_runtime;
```

To repair a PostgreSQL role that previously received DML on all tables, revoke its write permissions on the history table.

```sql
REVOKE INSERT, UPDATE, DELETE, TRUNCATE
    ON TABLE public."__EFMigrationsHistory" FROM valvra_runtime;
```

If the account receives write access through `PUBLIC` or another role it inherits or can assume, revoke the grants from those sources as well. Remove any remaining column-level INSERT or UPDATE grants. Rerun the setup database check with the runtime identity after correcting its permissions.

## Audit database service account

The default installation uses **one service account** for both inserts and reads, with `valvra_audit_runtime`: only SELECT and INSERT on the audit table. Roles and the table are created using the scripts in `deploy/` or the installation wizard's schema installation. As DBA, create the SQL Server login once and a user in each database. Example after running the audit script:

```sql
-- Run as DBA, not as Valvra's service account.
CREATE LOGIN [EXAMPLE\svcValvra$] FROM WINDOWS;
USE [Valvra];
CREATE USER [EXAMPLE\svcValvra$] FOR LOGIN [EXAMPLE\svcValvra$];
ALTER ROLE valvra_runtime ADD MEMBER [EXAMPLE\svcValvra$];
USE [ValvraAudit];
CREATE USER [EXAMPLE\svcValvra$] FOR LOGIN [EXAMPLE\svcValvra$];
ALTER ROLE valvra_audit_runtime ADD MEMBER [EXAMPLE\svcValvra$];
```

Create `valvra_runtime` as described above before assigning the role. Do not create logins/users again if they already exist. Choose Windows / Integrated Security for the vault and audit databases in setup; leave **Use a separate audit reader** unchecked. Valvra then stores no additional Windows credentials. The same login has different permissions in the two databases. Do not grant the account database/schema/table ownership, administrative roles, permission administration or broader privileges through AD groups/procedures. The MSSQL script denies UPDATE/DELETE/ALTER/TAKE OWNERSHIP on the audit table and ALTER/TAKE OWNERSHIP on its schema; do not grant specific column-level UPDATE permissions. CONTROL must not be granted. DENY CONTROL is not used because it would also block the required SELECT/INSERT permissions.

Separate identities remain an optional alternative: `valvra_audit_writer` for INSERT and `valvra_audit_reader` for SELECT. Enable a separate audit reader in setup. A separate Windows reader account uses a restricted network logon (`LOGON32_LOGON_NEW_CREDENTIALS`) around audit reads, and its credentials are stored in DPAPI-protected configuration. This is unnecessary for the default installation with one dMSA/gMSA account. The user's Windows identity is not forwarded. A separate SELECT-only database account is also possible.

The installation wizard requires INSERT on the writer connection and SELECT on the reader connection; both may have both permissions. It rejects UPDATE/DELETE/ALTER or TRUNCATE, including column-level UPDATE, and certain schema/ownership/administration permissions. Unknown results are rejected. These checks do not replace the DBA's review of broader roles, schema ownership or the ability to alter permissions. PostgreSQL roles lack SQL Server's DENY: broader permissions must not be inherited, and the runtime account must not be able to assume administrative roles. See [the audit guide](AUDIT.md) for the threat model and redelivery.

## Migrations from source

Run as the installation identity. The connection string is read from the process environment; do not put passwords in command-line arguments or store them in the repository:

```powershell
dotnet tool restore
$env:VALVRA_DB_PROVIDER = 'SqlServer' # or PostgreSql
$env:VALVRA_MIGRATION_CONNECTION = 'Server=db.example.se;Database=Valvra;Integrated Security=true;Encrypt=true;TrustServerCertificate=false'
dotnet ef database update --project src/Valvra.Migrations.SqlServer --startup-project src/Valvra.Web
Remove-Item Env:VALVRA_MIGRATION_CONNECTION
```

Choose `src/Valvra.Migrations.PostgreSql` for PostgreSQL. Back up the database before upgrades. Runtime startup never runs migrations automatically.
