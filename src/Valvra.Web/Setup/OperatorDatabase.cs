using System.Data.Common;
using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Data.SqlClient;
using Microsoft.EntityFrameworkCore;
using Npgsql;

namespace Valvra.Web.Setup;

// A local server-maintenance connection. Runtime passwords never enter the operator connection.
internal sealed class OperatorDatabase
{
    private readonly string provider;
    private readonly string connectionString;
    internal string Name { get; }
    internal string Runtime { get; }
    internal string DisplayName { get; }
    internal bool RuntimeTrustsSqlCertificate { get; private init; }
    private bool Sql => provider == "SqlServer";
    private string Schema => Sql ? "dbo" : "public";
    private string AuditTable => Sql ? "AuditEvents" : "audit_events";

    internal OperatorDatabase(string provider, string connection, string name, string server, string runtime)
    {
        this.provider = provider;
        connectionString = connection;
        Name = name;
        Runtime = runtime;
        DisplayName = $"{server} / {name} ({provider})";
        if (string.IsNullOrWhiteSpace(name) || string.IsNullOrWhiteSpace(server) || string.IsNullOrWhiteSpace(runtime)
            || !Printable(server) || !Printable(name) || !Printable(runtime)
            || (Sql ? name.Length > 128 || runtime.Length > 128 : Encoding.UTF8.GetByteCount(name) > 63 || Encoding.UTF8.GetByteCount(runtime) > 63))
            throw new ArgumentException("Server, databasnamn och driftkonto måste vara giltiga.");
        if (new[] { "master", "model", "msdb", "tempdb", "postgres", "template0", "template1" }.Contains(name, StringComparer.OrdinalIgnoreCase))
            throw new ArgumentException("En systemdatabas får inte användas som installationsmål.");
        if (new[] { "public", "dbo", "guest", "sys", "information_schema" }.Contains(runtime, StringComparer.OrdinalIgnoreCase))
            throw new ArgumentException("Välj ett separat driftkonto.");
    }

    private static bool Printable(string value) => !value.Any(character => char.IsControl(character)
        || char.GetUnicodeCategory(character) is UnicodeCategory.Format or UnicodeCategory.LineSeparator or UnicodeCategory.ParagraphSeparator);

    private static string SqlMaintenanceEndpoint(string input, bool multiSubnetFailover)
    {
        const string invalid = @"Ange den lokala SQL-instansen som localhost eller localhost\instans. För TCP, ange värd, värd\instans eller värd,port. Kontrollera eventuell aliasmappning på IIS-servern.";
        if (!Printable(input)) throw new ArgumentException(invalid);
        var address = input.Trim();
        var explicitTcp = address.StartsWith("tcp:", StringComparison.OrdinalIgnoreCase);
        var explicitSharedMemory = address.StartsWith("lpc:", StringComparison.OrdinalIgnoreCase);
        if (explicitTcp || explicitSharedMemory) address = address[4..];
        var parts = address.Split(',', 2, StringSplitOptions.TrimEntries);
        var server = parts[0].Split('\\', 2);
        var host = server[0];
        var local = host == "." || host.Equals("(local)", StringComparison.OrdinalIgnoreCase)
            || host.Equals("localhost", StringComparison.OrdinalIgnoreCase);
        var sharedMemory = local && !explicitTcp && parts.Length == 1 && !multiSubnetFailover;
        if (explicitSharedMemory && !sharedMemory) throw new ArgumentException(invalid);
        if (local) host = "localhost";
        if (Uri.CheckHostName(host) == UriHostNameType.Unknown) throw new ArgumentException(invalid);
        if (server.Length == 2)
        {
            if (!Regex.IsMatch(server[1], @"\A[\p{L}\p{M}\p{Nd}_$#@-]+\z")) throw new ArgumentException(invalid);
            host += "\\" + server[1];
        }
        if (parts.Length == 2)
        {
            if (!ushort.TryParse(parts[1], NumberStyles.None, CultureInfo.InvariantCulture, out var port) || port == 0) throw new ArgumentException(invalid);
            host += "," + port.ToString(CultureInfo.InvariantCulture);
        }
        return (sharedMemory ? "lpc:" : "tcp:") + host;
    }

    internal static OperatorDatabase New(string provider, string host, int port, string name, string runtime)
    {
        return provider switch
        {
            "SqlServer" => FromRuntime(provider, new SqlConnectionStringBuilder { DataSource = host, InitialCatalog = name, IntegratedSecurity = true }.ConnectionString, runtime),
            "PostgreSql" => FromRuntime(provider, new NpgsqlConnectionStringBuilder { Host = host, Port = port, Database = name, Username = runtime }.ConnectionString, runtime),
            _ => throw new ArgumentException("Okänd databasmotor.")
        };
    }

    internal static OperatorDatabase FromRuntime(string provider, string connection, string service, bool operatorTrustsSqlCertificate = false)
    {
        if (provider == "SqlServer")
        {
            var source = new SqlConnectionStringBuilder(connection);
            var op = new SqlConnectionStringBuilder
            {
                DataSource = SqlMaintenanceEndpoint(source.DataSource, source.MultiSubnetFailover), InitialCatalog = source.InitialCatalog, IntegratedSecurity = true,
                Encrypt = source.Encrypt == SqlConnectionEncryptOption.Strict ? SqlConnectionEncryptOption.Strict : SqlConnectionEncryptOption.Mandatory,
                TrustServerCertificate = operatorTrustsSqlCertificate && source.TrustServerCertificate, MultiSubnetFailover = source.MultiSubnetFailover,
                ConnectTimeout = source.ConnectTimeout, Pooling = false
            };
            return new(provider, op.ConnectionString, op.InitialCatalog, op.DataSource, source.IntegratedSecurity ? service : source.UserID)
            {
                RuntimeTrustsSqlCertificate = source.TrustServerCertificate && source.Encrypt != SqlConnectionEncryptOption.Strict
            };
        }
        if (provider != "PostgreSql") throw new ArgumentException("Okänd databasmotor.");
        var pg = new NpgsqlConnectionStringBuilder(connection);
        if (pg.Host is null || pg.Host.IndexOfAny(['/', '\\', ';']) >= 0 || !Printable(pg.Host))
            throw new ArgumentException("Ange PostgreSQL-serverns nätverksnamn för underhållsanslutningen.");
        var opPg = new NpgsqlConnectionStringBuilder
        {
            Host = pg.Host, Port = pg.Port, Database = pg.Database, SslMode = SslMode.VerifyFull, GssEncryptionMode = GssEncryptionMode.Disable,
            RequireAuth = "GSS,SSPI", SearchPath = "public", Timeout = pg.Timeout, Pooling = false
        };
        var operatorRole = Environment.GetEnvironmentVariable("VALVRA_SETUP_PGUSER");
        if (!string.IsNullOrWhiteSpace(operatorRole)) opPg.Username = operatorRole;
        var runtime = pg.Username ?? Environment.GetEnvironmentVariable("VALVRA_SETUP_PG_RUNTIME")
            ?? throw new InvalidOperationException("Ange IIS-kontots mappade PostgreSQL-roll i VALVRA_SETUP_PG_RUNTIME.");
        return new(provider, opPg.ConnectionString, pg.Database ?? "", $"{pg.Host}:{pg.Port}", runtime);
    }

    internal DbConnection Connect(bool maintenance = false) => Sql
        ? new SqlConnection(new SqlConnectionStringBuilder(connectionString) { InitialCatalog = maintenance ? "master" : Name }.ConnectionString)
        : new NpgsqlConnection(new NpgsqlConnectionStringBuilder(connectionString) { Database = maintenance ? "postgres" : Name }.ConnectionString);

    internal async Task PrepareFreshAsync(bool audit, bool apply)
    {
        Console.WriteLine($"{(apply ? "Förbereder" : "Kontrollerar")} {DisplayName}");
        await using var admin = Connect(maintenance: true);
        await admin.OpenAsync();
        await CheckAccountsAsync(admin);
        bool exists = await CountAsync(admin, Sql
            ? "SELECT COUNT(*) FROM sys.databases WHERE name=@name"
            : "SELECT COUNT(*) FROM pg_database WHERE datname=@name", Name) != 0;
        if (!exists)
        {
            if (!apply) return;
            await ExecuteAsync(admin, $"CREATE DATABASE {Quote(Name)}");
        }

        await using var db = SetupValidator.Db(provider, connectionString);
        await using var cn = Connect();
        await cn.OpenAsync();
        await CheckDefaultSchemaAsync(cn);
        var tables = db.Model.GetEntityTypes().Select(x => x.GetTableName()!).Distinct().ToArray();
        var actual = new List<string>();
        await using (var list = cn.CreateCommand())
        {
            list.CommandText = Sql
                ? "SELECT SCHEMA_NAME(schema_id)+'.'+name FROM sys.objects WHERE is_ms_shipped=0 AND type IN ('U','V','P','SN','SO','FN','IF','TF')"
                : "SELECT n.nspname||'.'||c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname NOT LIKE 'pg_%' AND n.nspname<>'information_schema' AND c.relkind IN ('r','p','v','m','f','S')";
            await using var reader = await list.ExecuteReaderAsync();
            while (await reader.ReadAsync()) actual.Add(reader.GetString(0));
        }
        if (actual.Count > 0)
        {
            var expected = (audit ? new[] { AuditTable } : tables.Append("__EFMigrationsHistory")).Select(t => $"{Schema}.{t}").ToHashSet();
            if (actual.Any(t => !expected.Contains(t)) || !actual.Contains($"{Schema}.{(audit ? AuditTable : "__EFMigrationsHistory")}"))
                throw new InvalidOperationException($"{Name} innehåller främmande objekt. Välj en tom databas.");
            if (audit && await CountAsync(cn, Sql
                ? "SELECT COUNT(*) FROM sys.fn_listextendedproperty('ValvraSetup', 'SCHEMA','dbo','TABLE','AuditEvents',NULL,NULL) WHERE CAST(value AS nvarchar(128))='audit-v1'"
                : "SELECT COUNT(*) WHERE obj_description('public.audit_events'::regclass)='Valvra Setup audit-v1'") != 1)
                throw new InvalidOperationException("Auditdatabasen innehåller ett tidigare schema. Välj en tom databas.");
            if (!audit) await CheckHistoryAsync(db, upgrade: false);
            foreach (var table in actual.Where(t => t != $"{Schema}.__EFMigrationsHistory"))
                if (await CountAsync(cn, $"SELECT CASE WHEN EXISTS (SELECT 1 FROM {Schema}.{Quote(table[(Schema.Length + 1)..])}) THEN 1 ELSE 0 END") != 0)
                    throw new InvalidOperationException($"{Name} innehåller data. Nyinstallation kräver tomma databaser.");
        }
        if (!apply) return;
        if (!audit) await db.Database.MigrateAsync();
        await using var transaction = await cn.BeginTransactionAsync();
        if (Sql)
        {
            var login = Quote(Runtime);
            if (await CountAsync(cn, "SELECT COUNT(*) FROM sys.server_principals WHERE name=@name", Runtime, transaction) == 0)
                await ExecuteAsync(cn, $"CREATE LOGIN {login} FROM WINDOWS", transaction);
            if (await CountAsync(cn, "SELECT COUNT(*) FROM sys.database_principals WHERE sid=SUSER_SID(@name)", Runtime, transaction) == 0)
                await ExecuteAsync(cn, $"CREATE USER {login} FOR LOGIN {login}", transaction);
        }
        var principal = await PrincipalAsync(cn, transaction);
        if (audit)
        {
            if (actual.Count == 0) await InstallAuditAsync(cn, transaction);
            await ExecuteAsync(cn, Sql ? $"IF NOT EXISTS (SELECT 1 FROM sys.database_role_members WHERE role_principal_id=DATABASE_PRINCIPAL_ID('valvra_audit_runtime') AND member_principal_id=(SELECT principal_id FROM sys.database_principals WHERE sid=SUSER_SID(@name))) ALTER ROLE valvra_audit_runtime ADD MEMBER {principal}"
                : $"GRANT USAGE ON SCHEMA public TO {principal}; GRANT SELECT, INSERT ON public.audit_events TO {principal}", transaction, Sql ? Runtime : null);
        }
        else
        {
            if (!Sql) await ExecuteAsync(cn, $"REVOKE CREATE ON SCHEMA public FROM PUBLIC; GRANT USAGE ON SCHEMA public TO {principal}", transaction);
            foreach (var table in tables)
                await ExecuteAsync(cn, $"GRANT SELECT, INSERT, UPDATE, DELETE ON {Schema}.{Quote(table)} TO {principal}", transaction);
            await ExecuteAsync(cn, $"GRANT SELECT ON {Schema}.{Quote("__EFMigrationsHistory")} TO {principal}", transaction);
        }
        if (!Sql) await ExecuteAsync(cn, $"GRANT CONNECT ON DATABASE {Quote(Name)} TO {principal}", transaction);
        await transaction.CommitAsync();
    }

    internal async Task UpgradeAsync(bool apply)
    {
        await using var cn = Connect();
        await cn.OpenAsync();
        await CheckDefaultSchemaAsync(cn);
        await CheckAccountsAsync(cn);
        var principal = await PrincipalAsync(cn);
        await using var db = SetupValidator.Db(provider, connectionString);
        await CheckHistoryAsync(db, upgrade: true);
        var pending = (await db.Database.GetPendingMigrationsAsync()).ToArray();
        if (pending.Length > 0 && await CountAsync(cn, Sql
            ? "SELECT CASE WHEN HAS_PERMS_BY_NAME(DB_NAME(),'DATABASE','CREATE TABLE')=1 AND HAS_PERMS_BY_NAME('dbo','SCHEMA','ALTER')=1 AND HAS_PERMS_BY_NAME('dbo.__EFMigrationsHistory','OBJECT','INSERT')=1 THEN 1 ELSE 0 END"
            : """SELECT CASE WHEN has_schema_privilege(current_user,'public','CREATE') AND has_table_privilege(current_user,'public."__EFMigrationsHistory"','INSERT') THEN 1 ELSE 0 END""") != 1)
            throw new InvalidOperationException("Underhållskontot saknar rättigheter för den väntande migreringen.");
        Console.WriteLine(pending.Length == 0 ? "Valvschemat är aktuellt." : $"Planerad migrering: {string.Join(", ", pending)}");
        if (!apply) return;
        await db.Database.MigrateAsync();
        // Match fresh-install grants for every mapped vault table. Reapplying them also
        // makes a retry safe if migration completed but granting access failed.
        foreach (var table in db.Model.GetEntityTypes().Select(x => x.GetTableName()!).Distinct())
            await ExecuteAsync(cn, $"GRANT SELECT, INSERT, UPDATE, DELETE ON {Schema}.{Quote(table)} TO {principal}");
        if ((await db.Database.GetPendingMigrationsAsync()).Any()) throw new InvalidOperationException("Valvschemat är inte färdigmigrerat.");
        Console.WriteLine("Valvschema och driftkontots tabellåtkomst är klara.");
    }

    private async Task CheckAccountsAsync(DbConnection cn)
    {
        if (await CountAsync(cn, Sql ? "SELECT CASE WHEN SUSER_SID()=SUSER_SID(@name) OR SUSER_SNAME()=@name THEN 1 ELSE 0 END"
            : "SELECT CASE WHEN session_user=@name THEN 1 ELSE 0 END", Runtime) != 0)
            throw new InvalidOperationException("Kör setup med ett separat underhållskonto. Driftkontot äger inte schemat.");
        if (!Sql && await CountAsync(cn, "SELECT COUNT(*) FROM pg_roles WHERE rolname=@name AND rolcanlogin AND NOT rolsuper AND NOT rolcreaterole AND NOT rolcreatedb", Runtime) != 1)
            throw new InvalidOperationException("Driftkontot måste vara en befintlig PostgreSQL-inloggningsroll med begränsade rättigheter.");
        if (Sql && await CountAsync(cn, "SELECT CASE WHEN IS_SRVROLEMEMBER('sysadmin',@name)=1 THEN 1 ELSE 0 END", Runtime) != 0)
            throw new InvalidOperationException("IIS-tjänstekontot har serveradministratörsrättigheter i SQL Server.");
    }

    private async Task CheckDefaultSchemaAsync(DbConnection cn)
    {
        if (Sql && await CountAsync(cn, "SELECT CASE WHEN SCHEMA_NAME()='dbo' THEN 1 ELSE 0 END") != 1)
            throw new InvalidOperationException("Underhållskontot behöver dbo som standardschema i Valvras databaser.");
    }

    private async Task<string> PrincipalAsync(DbConnection cn, DbTransaction? tx = null)
    {
        if (!Sql) return Quote(Runtime);
        await using var cmd = Command(cn, "SELECT name FROM sys.database_principals WHERE sid=SUSER_SID(@name) AND principal_id>4", tx, Runtime);
        return await cmd.ExecuteScalarAsync() is string principal ? Quote(principal)
            : throw new InvalidOperationException($"Databasanvändare för driftkontot {Runtime} saknas i {Name}. Kontrollera login och användarmappning.");
    }

    private async Task CheckHistoryAsync(Valvra.Infrastructure.Data.VaultDbContext db, bool upgrade)
    {
        var known = db.Database.GetMigrations().ToArray();
        var applied = (await db.Database.GetAppliedMigrationsAsync()).ToArray();
        var baseline = Array.FindIndex(known, id => id.EndsWith("_IntegrityAndLicenseHistory", StringComparison.Ordinal));
        if (!applied.SequenceEqual(known.Take(applied.Length)) || (upgrade && (baseline < 0 || applied.Length <= baseline)))
            throw new InvalidOperationException("Migrationshistoriken matchar inte en version som paketet kan uppgradera. Kontrollera databas och paket.");
    }

    private async Task InstallAuditAsync(DbConnection cn, DbTransaction tx)
    {
        var script = await File.ReadAllTextAsync(Path.Combine(AppContext.BaseDirectory, "deploy", Sql ? "audit-sqlserver.sql" : "audit-postgresql.sql"));
        if (!Sql)
        {
            // PostgreSQL roles are cluster-wide. Use a direct per-database grant for the selected login.
            script = script[..script.IndexOf("CREATE ROLE valvra_audit_writer", StringComparison.Ordinal)]
                + "\nREVOKE ALL ON public.audit_events FROM PUBLIC; REVOKE CREATE ON SCHEMA public FROM PUBLIC;";
        }
        foreach (var batch in Regex.Split(script, @"^\s*GO[ \t]*\r?$", RegexOptions.Multiline | RegexOptions.IgnoreCase))
            if (!string.IsNullOrWhiteSpace(batch)) await ExecuteAsync(cn, batch, tx);
        await ExecuteAsync(cn, Sql
            ? "EXEC sys.sp_addextendedproperty 'ValvraSetup','audit-v1','SCHEMA','dbo','TABLE','AuditEvents'"
            : "COMMENT ON TABLE public.audit_events IS 'Valvra Setup audit-v1'", tx);
    }

    private string Quote(string name) => Sql ? new SqlCommandBuilder().QuoteIdentifier(name) : new NpgsqlCommandBuilder().QuoteIdentifier(name);

    private static DbCommand Command(DbConnection cn, string sql, DbTransaction? tx, string? name = null)
    {
        var cmd = cn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = sql;
        cmd.CommandTimeout = 120;
        if (name != null)
        {
            var parameter = cmd.CreateParameter();
            parameter.ParameterName = "name";
            parameter.Value = name;
            cmd.Parameters.Add(parameter);
        }
        return cmd;
    }

    private static async Task<int> CountAsync(DbConnection cn, string sql, string? name = null, DbTransaction? tx = null)
    {
        await using var cmd = Command(cn, sql, tx, name);
        return Convert.ToInt32(await cmd.ExecuteScalarAsync(), CultureInfo.InvariantCulture);
    }

    private static async Task ExecuteAsync(DbConnection cn, string sql, DbTransaction? tx = null, string? name = null)
    {
        await using var cmd = Command(cn, sql, tx, name);
        await cmd.ExecuteNonQueryAsync();
    }
}
