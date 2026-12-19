using System.Data.Common;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Data.SqlClient;
using Microsoft.EntityFrameworkCore;
using Npgsql;
using Valvra.Core;
using Valvra.Infrastructure.Auditing;
using Valvra.Infrastructure.Configuration;
using Valvra.Infrastructure.Data;
using Valvra.Infrastructure.Identity;
using Valvra.Infrastructure.Security;
using Valvra.Infrastructure.Services;
using Valvra.Web.Administration;

namespace Valvra.Web.Setup;

public sealed class DatabaseSetupInput
{
    public string Provider { get; set; } = "SqlServer";
    public string Server { get; set; } = "";
    public int Port { get; set; } = 5432;
    public string Database { get; set; } = "";
    public string Authentication { get; set; } = "Windows";
    public string Username { get; set; } = "";
    public string Password { get; set; } = "";
    public bool TrustServerCertificate { get; set; }
    public bool MultiSubnetFailover { get; set; }
    public int ConnectTimeoutSeconds { get; set; } = 10;
}
public sealed class SetupRequest
{
    public string AllowedHosts { get; set; } = "";
    public DatabaseSetupInput Vault { get; set; } = new();
    public DatabaseSetupInput AuditWriter { get; set; } = new();
    public DatabaseSetupInput AuditReader { get; set; } = new();
    public bool UseSeparateAuditReader { get; set; }
    public WindowsConnectionCredentials? AuditReaderWindowsCredentials { get; set; }
    public KeyProtectionOptions KeyProtection { get; set; } = new();
    public ActiveDirectoryOptions ActiveDirectory { get; set; } = new();
    public IdentitySelection Identity { get; set; } = new();
    public LdapTestOptions LdapTests { get; set; } = new();
    public string AuditSigningThumbprint { get; set; } = "";
    public string IntegritySigningThumbprint { get; set; } = "";
    public string[] IntegrityVerificationThumbprints { get; set; } = [];
    public string[] AuditVerificationThumbprints { get; set; } = [];
    public bool ProvisionSchemas { get; set; }
    public DatabaseSetupInput? VaultProvisioning { get; set; }
    public DatabaseSetupInput? AuditProvisioning { get; set; }
}
public sealed record SetupCheck(string Name, bool Passed, string Message, string? Details = null);
public sealed record SetupValidation(InstallationSettings Settings, IReadOnlyList<SetupCheck> Checks)
{
    public bool Passed => Checks.All(x => x.Passed);
}

public sealed class SetupValidator(IWebHostEnvironment environment,
    Valvra.Web.Diagnostics.ApplicationDiagnostics? diagnostics = null, IHttpContextAccessor? httpContext = null)
{
    public async Task<IReadOnlyList<SetupCheck>> TestDatabasesAsync(SetupRequest request, CancellationToken ct)
    {
        if (request.Vault is null || request.AuditWriter is null)
            throw new VaultValidationException("Ogiltiga databasinställningar.");
        var checks = new List<SetupCheck>();
        async Task Check(string name, DatabaseSetupInput? input, WindowsConnectionCredentials? credentials = null,
            DatabaseSetupInput? runtime = null)
        {
            try
            {
                if (input is null) throw new VaultValidationException("Installationsanslutningar krävs.");
                // Test the supplied identity with a new connection. Never keep setup logins in a pool.
                var connectionString = runtime is null ? Connection(input, pooling: false) : ProvisioningConnection(runtime, input);
                await WindowsCredentialRunner.RunAsync(credentials, async () =>
                {
                    await using var connection = Open(input.Provider, connectionString);
                    await connection.OpenAsync(ct);
                    await using var command = connection.CreateCommand();
                    command.CommandText = "SELECT 1";
                    command.CommandTimeout = 10;
                    await command.ExecuteScalarAsync(ct);
                    return true;
                });
                checks.Add(new(name, true, "Anslutning och autentisering lyckades."));
                diagnostics?.SetupCheck(name, true, httpContext?.HttpContext?.TraceIdentifier);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                diagnostics?.SetupCheck(name, false, httpContext?.HttpContext?.TraceIdentifier);
                diagnostics?.Failure("Setup.DatabaseConnection", ex, httpContext?.HttpContext?.TraceIdentifier);
                checks.Add(new(name, false, "Kunde inte ansluta. Kontrollera server, databas, TLS och kontots åtkomst.",
                    SetupErrorDetails.Format(ex, [request.Vault?.Password, request.AuditWriter?.Password, request.AuditReader?.Password,
                        request.VaultProvisioning?.Password, request.AuditProvisioning?.Password,
                        request.AuditReaderWindowsCredentials?.Password,
                        httpContext?.HttpContext?.Request.Headers["X-SETUP-TOKEN"].ToString()])));
            }
        }
        await Check("Valvdatabas", request.Vault);
        await Check("Auditdatabas (SELECT och INSERT)", request.AuditWriter);
        if (request.UseSeparateAuditReader)
            await Check("Audit – läskoppling (endast SELECT)", request.AuditReader, ReaderCredentials(request));
        if (request.ProvisionSchemas)
        {
            await Check("Valvets installationskonto", request.VaultProvisioning, runtime: request.Vault);
            await Check("Auditdatabasens installationskonto", request.AuditProvisioning, runtime: request.AuditWriter);
        }
        return checks;
    }

    public async Task<SetupValidation> ValidateAsync(SetupRequest request, string currentSid, CancellationToken ct, Guid? installationId = null, string? existingCheckpointDirectory = null)
    {
        var settings = Build(request);
        if (installationId is { } stableId) settings.Integrity.InstallationId = settings.AuditDatabase.InstallationId = stableId;
        var checks = new List<SetupCheck>();
        async Task Check(string name, Func<Task> check, string success, string failure, Func<Exception, string>? describeFailure = null)
        {
            try
            {
                await check(); checks.Add(new(name, true, success));
                diagnostics?.SetupCheck(name, true, httpContext?.HttpContext?.TraceIdentifier);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                diagnostics?.SetupCheck(name, false, httpContext?.HttpContext?.TraceIdentifier);
                diagnostics?.Failure("Setup." + name, ex, httpContext?.HttpContext?.TraceIdentifier);
                checks.Add(new(name, false, describeFailure?.Invoke(ex) ?? failure, SetupErrorDetails.Format(ex,
                    [request.Vault.Password, request.AuditWriter.Password, request.AuditReader?.Password,
                        request.VaultProvisioning?.Password, request.AuditProvisioning?.Password,
                        request.AuditReaderWindowsCredentials?.Password,
                        httpContext?.HttpContext?.Request.Headers["X-SETUP-TOKEN"].ToString()])));
            }
        }
        await Check("Konfiguration", () =>
        {
            using var json = new SettingsStream(JsonSerializer.SerializeToUtf8Bytes(settings));
            ValvraRegistration.ValidateProduction(new ConfigurationBuilder().AddJsonStream(json).Build());
            DirectorySettings.From(settings).Validate(ProviderRegistry.BuiltIn());
            return Task.CompletedTask;
        }, "Databaser och nycklar är åtskilda; TLS krävs.", "Kontrollera att valv och audit är separata databaser och att certifikaten är olika.");
        if (!checks.All(x => x.Passed)) return new(settings, checks);
        await Check("Active Directory", async () =>
        {
            if (!OperatingSystem.IsWindows()) throw new PlatformNotSupportedException();
            var actor = await ProviderRegistry.BuiltIn().Directory(settings.Identity.DirectoryProviderId).Create(settings.ActiveDirectory).ResolveAsync(currentSid, ct);
            if (!actor.IsEnabled) throw new AccessDeniedException();
        }, "Ditt personkonto är aktivt och kan verifieras. Första installatören blir administratör.", "Kontrollera LDAPS-certifikat, katalogläsrätt och ditt personkonto.", SetupDirectoryDiagnostics.Describe);
        await Check("Krypteringscertifikat", () =>
        {
            var protector = new CertificateKeyProtector(settings.KeyProtection);
            var key = RandomNumberGenerator.GetBytes(32);
            try
            {
                var unwrapped = protector.Unwrap(protector.ActiveKeyId, protector.Wrap(key));
                try { if (!CryptographicOperations.FixedTimeEquals(key, unwrapped)) throw new CryptographicException(); }
                finally { CryptographicOperations.ZeroMemory(unwrapped); }
            }
            finally { CryptographicOperations.ZeroMemory(key); }
            return Task.CompletedTask;
        }, "Tjänsten kan kryptera och dekryptera datanycklar.", "Certifikatet måste finnas i LocalMachine/My, ha RSA-3072 eller större och rätt privatnyckelbehörighet.");
        await Check("Auditcertifikat", () =>
        {
            var signer = new CertificateAuditSigner(settings.AuditDatabase);
            var value = new AuditEvent(Guid.NewGuid(), Guid.NewGuid(), DateTimeOffset.UtcNow, "ad", currentSid,
                "Setup.CertificateCheck", null, AuditPhase.Event, "Success", "setup", InstallationId: settings.Integrity.InstallationId);
            if (!signer.Verify(signer.Sign(value))) throw new CryptographicException();
            return Task.CompletedTask;
        }, "Tjänsten kan signera och verifiera audithändelser.", "Kontrollera auditcertifikat och tjänstens privatnyckelåtkomst.");
        await Check("Integritetscertifikat", () =>
        {
            var signer = new CertificateIntegritySigner(settings.Integrity);
            if (!signer.Verify(signer.Sign(settings.Integrity.InstallationId, 0, new string('0', 64)))) throw new CryptographicException();
            return Task.CompletedTask;
        }, "Tjänsten kan skydda valvets kontrollpunkt.", "Kontrollera det separata integritetscertifikatet och privatnyckelåtkomsten.");
        if (!checks.All(x => x.Passed)) return new(settings, checks);
        if (request.ProvisionSchemas)
        {
            await Check("Valvets driftkonto", async () =>
            {
                await using var runtime = Open(settings.VaultDatabase.Provider, settings.VaultDatabase.ConnectionString);
                await runtime.OpenAsync(ct);
                await CheckVaultAuthorityAsync(runtime, settings.VaultDatabase.Provider, ct);
            }, "Driftkontots administrativa rättigheter har kontrollerats.", VaultConnectionFailure,
                ex => ex is VaultValidationException ? ex.Message : VaultConnectionFailure);
            if (!checks.All(x => x.Passed)) return new(settings, checks);
            await Check("Databasscheman", async () =>
            {
                if (request.VaultProvisioning is null || request.AuditProvisioning is null)
                    throw new VaultValidationException("Installationsanslutningar krävs.");
                var vaultProvision = ProvisioningConnection(request.Vault, request.VaultProvisioning);
                var auditProvision = ProvisioningConnection(request.AuditWriter, request.AuditProvisioning);
                await using var db = Db(request.Vault.Provider, vaultProvision);
                await db.Database.MigrateAsync(ct);
                await using var connection = Open(request.AuditWriter.Provider, auditProvision);
                await connection.OpenAsync(ct);
                await using var exists = connection.CreateCommand();
                exists.CommandText = request.AuditWriter.Provider == "SqlServer"
                    ? "SELECT CASE WHEN OBJECT_ID('dbo.AuditEvents', 'U') IS NULL THEN 0 ELSE 1 END"
                    : "SELECT CASE WHEN to_regclass('public.audit_events') IS NULL THEN 0 ELSE 1 END";
                if (Convert.ToInt32(await exists.ExecuteScalarAsync(ct), System.Globalization.CultureInfo.InvariantCulture) == 0)
                {
                    var path = Path.Combine(environment.ContentRootPath, "deploy", request.AuditWriter.Provider == "SqlServer" ? "audit-sqlserver.sql" : "audit-postgresql.sql");
                    var script = await File.ReadAllTextAsync(path, ct);
                    foreach (var batch in Regex.Split(script, @"^GO\s*$", RegexOptions.Multiline | RegexOptions.IgnoreCase))
                    {
                        if (string.IsNullOrWhiteSpace(batch)) continue;
                        await using var command = connection.CreateCommand(); command.CommandTimeout = 60; command.CommandText = batch;
                        await command.ExecuteNonQueryAsync(ct);
                    }
                }
            }, "Valvschema migrerat och audittabell förberedd.", "Kontrollera installationskontonas rättigheter. Befintliga databaser kan ha uppdaterats; kontrollera dem innan nytt försök.");
            if (!checks.All(x => x.Passed)) return new(settings, checks);
        }
        await Check("Valvdatabas", async () =>
        {
            await using var db = Db(settings.VaultDatabase.Provider, settings.VaultDatabase.ConnectionString);
            await CheckVaultPermissionsAsync(db, ct);
            if ((await db.Database.GetPendingMigrationsAsync(ct)).Any()) throw new InvalidOperationException();
            if (existingCheckpointDirectory is not null)
                await new VaultIntegrity(db, new FileIntegrityCheckpointStore(existingCheckpointDirectory), new CertificateIntegritySigner(settings.Integrity), settings.Integrity)
                    .RunAsync(() => Task.CompletedTask, ct);
            else if (await db.Groups.AnyAsync(ct) || await db.Resources.AnyAsync(ct) || await db.Grants.AnyAsync(ct)
                || await db.Owners.AnyAsync(ct) || await db.Secrets.AnyAsync(ct) || await db.Licenses.AnyAsync(ct) || await db.Audit.AnyAsync(ct))
                throw new InvalidOperationException("Fresh installation requires an empty vault.");
            await db.Groups.Take(1).ToListAsync(ct);
        }, "Runtime-identiteten kan ansluta och valvschemat är aktuellt.", VaultConnectionFailure,
            ex => ex is VaultValidationException && ex.Message is VaultAuthorityFailure or VaultTableFailure or VaultHistoryFailure ? ex.Message : VaultConnectionFailure);
        await Check("Audit: INSERT utan ändringsrätt", async () =>
        {
            await CheckPermissionsAsync(settings.AuditDatabase, writer: true, ct);
            var signer = new CertificateAuditSigner(settings.AuditDatabase);
            await new DatabaseAuditTransport(settings.AuditDatabase, signer).SendAsync(signer.Sign(new AuditEvent(Guid.NewGuid(), Guid.NewGuid(),
                DateTimeOffset.UtcNow, "ad", currentSid, "Setup.DatabaseCheck", null, AuditPhase.Event, "Success", "setup", InstallationId: settings.Integrity.InstallationId)), ct);
        }, "Tjänsten kan lägga till en signerad rad men saknar ändrings- och raderingsrätt.", "Kontrollera audittabell, INSERT-rätt och att tjänstekontot saknar administrativa rättigheter.");
        await Check("Audit: SELECT utan ändringsrätt", async () =>
        {
            await WindowsCredentialRunner.RunAsync(settings.AuditDatabase.ReaderWindowsCredentials, async () =>
            { await CheckPermissionsAsync(settings.AuditDatabase, writer: false, ct); return true; });
            await new AuditReader(settings.AuditDatabase, new CertificateAuditSigner(settings.AuditDatabase))
                .ReadAsync(new Actor("ad", currentSid, currentSid, new HashSet<string>(), true, true, true), new(null, null, null, null, null), ct);
        }, "Tjänsten kan läsa och verifiera poster men saknar ändrings- och raderingsrätt.", "Kontrollera SELECT-rätt och att tjänstekontot saknar administrativa rättigheter.");
        return new(settings, checks);
    }

    private static WindowsConnectionCredentials? ReaderCredentials(SetupRequest request) =>
        request.UseSeparateAuditReader && request.AuditReader?.Authentication == "Windows"
            && !string.IsNullOrWhiteSpace(request.AuditReaderWindowsCredentials?.Username)
            ? request.AuditReaderWindowsCredentials : null;

    public static InstallationSettings Build(SetupRequest request)
    {
        var installationId = Guid.NewGuid();
        var reader = request.UseSeparateAuditReader ? request.AuditReader : request.AuditWriter;
        if (request.Vault is null || request.AuditWriter is null || reader is null)
            throw new VaultValidationException("Ogiltiga databasinställningar.");
        if (request.AuditWriter.Provider != reader.Provider) throw new VaultValidationException("Auditanslutningarna måste använda samma databasprovider.");
        return new InstallationSettings
        {
            AllowedHosts = request.AllowedHosts,
            VaultDatabase = new() { Provider = request.Vault.Provider, ConnectionString = Connection(request.Vault) },
            AuditDatabase = new() { InstallationId = installationId, Provider = request.AuditWriter.Provider, WriterConnectionString = Connection(request.AuditWriter),
                ReaderConnectionString = Connection(reader), ReaderWindowsCredentials = ReaderCredentials(request),
                SigningCertificateThumbprint = request.AuditSigningThumbprint, VerificationCertificateThumbprints = request.AuditVerificationThumbprints },
            KeyProtection = request.KeyProtection, ActiveDirectory = request.ActiveDirectory, Identity = request.Identity, LdapTests = request.LdapTests,
            Integrity = new() { InstallationId = installationId, SigningCertificateThumbprint = request.IntegritySigningThumbprint, VerificationCertificateThumbprints = request.IntegrityVerificationThumbprints }
        };
    }

    public async Task InitializeIntegrityAsync(InstallationSettings settings, string directory, CancellationToken ct)
    {
        await using var db = Db(settings.VaultDatabase.Provider, settings.VaultDatabase.ConnectionString);
        var integrity = new VaultIntegrity(db, new FileIntegrityCheckpointStore(directory), new CertificateIntegritySigner(settings.Integrity), settings.Integrity);
        await integrity.InitializeEmptyAsync(ct);
        settings.AuditDatabase.InstallationId = settings.Integrity.InstallationId;
    }
    public async Task BootstrapAdministratorAsync(InstallationSettings settings, string checkpointDirectory, string subjectId, string correlation, CancellationToken ct)
    {
        if (!OperatingSystem.IsWindows()) throw new PlatformNotSupportedException("Active Directory bootstrap requires Windows.");
        await using var db = Db(settings.VaultDatabase.Provider, settings.VaultDatabase.ConnectionString);
        var integrity = new VaultIntegrity(db, new FileIntegrityCheckpointStore(checkpointDirectory), new CertificateIntegritySigner(settings.Integrity), settings.Integrity);
        var directory = ProviderRegistry.BuiltIn().Directory(settings.Identity.DirectoryProviderId).Create(settings.ActiveDirectory);
        var actor = await directory.ResolveAsync(subjectId, ct);
        var signer = new CertificateAuditSigner(settings.AuditDatabase);
        var audit = new AuditService(db, new DatabaseAuditTransport(settings.AuditDatabase, signer), TimeProvider.System, signer, integrity);
        await new GlobalRoleService(db, integrity, audit, directory, TimeProvider.System).BootstrapAsync(actor, correlation, ct);
    }

    internal static string ProvisioningConnection(DatabaseSetupInput runtime, DatabaseSetupInput input)
    {
        if (input.Provider != runtime.Provider || input.Server != runtime.Server || input.Database != runtime.Database
            || input.Provider == "PostgreSql" && input.Port != runtime.Port
            || input.TrustServerCertificate != runtime.TrustServerCertificate || input.MultiSubnetFailover != runtime.MultiSubnetFailover)
            throw new VaultValidationException("Installationsanslutningarna måste peka på samma databaser som runtime-anslutningarna.");
        return Connection(input, pooling: false);
    }

    public static string Connection(DatabaseSetupInput input) => Connection(input, pooling: true);

    private static string Connection(DatabaseSetupInput input, bool pooling)
    {
        if (string.IsNullOrWhiteSpace(input.Server) || string.IsNullOrWhiteSpace(input.Database)
            || input.Server.Length > 256 || input.Database.Length > 128 || input.Username is null || input.Username.Length > 256
            || input.Password is null || input.Password.Length > 1024
            || input.Authentication == "Password" && (string.IsNullOrWhiteSpace(input.Username) || input.Password.Length == 0)
            || input.ConnectTimeoutSeconds is < 1 or > 120
            || input.Authentication is not ("Windows" or "Password")) throw new VaultValidationException("Ogiltiga databasinställningar.");
        if (input.Provider == "SqlServer")
        {
            var sql = new SqlConnectionStringBuilder { DataSource = input.Server, InitialCatalog = input.Database,
                IntegratedSecurity = input.Authentication == "Windows", Encrypt = SqlConnectionEncryptOption.Mandatory,
                TrustServerCertificate = input.TrustServerCertificate, MultiSubnetFailover = input.MultiSubnetFailover,
                ConnectTimeout = input.ConnectTimeoutSeconds, Pooling = pooling };
            if (!sql.IntegratedSecurity) { sql.UserID = input.Username; sql.Password = input.Password; }
            return sql.ConnectionString;
        }
        if (input.Provider == "PostgreSql")
        {
            if (input.Port is < 1 or > 65535) throw new VaultValidationException("Ogiltig databasport.");
            if (input.TrustServerCertificate || input.MultiSubnetFailover || !ValvraRegistration.IsPostgreSqlHost(input.Server))
                throw new VaultValidationException("Ogiltiga databasinställningar.");
            var pg = new NpgsqlConnectionStringBuilder { Host = input.Server, Port = input.Port, Database = input.Database,
                SslMode = SslMode.VerifyFull, Timeout = input.ConnectTimeoutSeconds, Pooling = pooling };
            if (!string.IsNullOrWhiteSpace(input.Username)) pg.Username = input.Username;
            if (input.Authentication == "Password") pg.Password = input.Password;
            return ValvraRegistration.PostgreSqlConnection(pg);
        }
        throw new VaultValidationException("Databasprovider saknar stöd.");
    }

    internal static VaultDbContext Db(string provider, string connection)
    {
        var options = new DbContextOptionsBuilder<VaultDbContext>();
        if (provider == "SqlServer") options.UseSqlServer(connection, x => x.MigrationsAssembly("Valvra.Migrations.SqlServer"));
        else options.UseNpgsql(connection, x => x.MigrationsAssembly("Valvra.Migrations.PostgreSql"));
        return new(options.Options);
    }
    private static DbConnection Open(string provider, string connection) => provider == "SqlServer" ? new SqlConnection(connection) : new NpgsqlConnection(connection);

    private const string VaultAuthorityFailure = "Använd ett separat driftkonto utan administratörs-, ägar- eller schemaändringsrättigheter i valvdatabasen.";
    private const string VaultTableFailure = "Ge driftkontot SELECT, INSERT, UPDATE och DELETE på valvets tabeller samt SELECT på migreringshistoriken. Kontrollera att schemat är installerat.";
    private const string VaultHistoryFailure = "Driftkontot får bara läsa migreringshistoriken. Ta bort skrivrättigheterna på __EFMigrationsHistory från kontot och dess roller.";
    private const string VaultConnectionFailure = "Kontrollera anslutning, Windows/SQL-rättigheter och att schemat har installerats.";

    private static async Task CheckVaultAuthorityAsync(DbConnection connection, string provider, CancellationToken ct)
    {
        await using var command = connection.CreateCommand();
        command.CommandText = provider == "SqlServer"
            ? """
                SELECT CASE WHEN IS_SRVROLEMEMBER('sysadmin')=0 AND IS_SRVROLEMEMBER('securityadmin')=0 AND IS_SRVROLEMEMBER('dbcreator')=0
                    AND IS_ROLEMEMBER('db_owner')=0 AND IS_ROLEMEMBER('db_ddladmin')=0 AND IS_ROLEMEMBER('db_securityadmin')=0
                    AND HAS_PERMS_BY_NAME(NULL,NULL,'CONTROL SERVER')=0
                    AND HAS_PERMS_BY_NAME(DB_NAME(),'DATABASE','CONTROL')=0
                    AND HAS_PERMS_BY_NAME(DB_NAME(),'DATABASE','CREATE TABLE')=0
                    AND HAS_PERMS_BY_NAME(DB_NAME(),'DATABASE','CREATE SCHEMA')=0
                    AND HAS_PERMS_BY_NAME('dbo','SCHEMA','ALTER')=0 AND HAS_PERMS_BY_NAME('dbo','SCHEMA','TAKE OWNERSHIP')=0
                    AND NOT EXISTS (SELECT 1 FROM sys.tables WHERE schema_id=SCHEMA_ID('dbo')
                        AND (HAS_PERMS_BY_NAME('dbo.'+QUOTENAME(name),'OBJECT','ALTER')=1
                        OR HAS_PERMS_BY_NAME('dbo.'+QUOTENAME(name),'OBJECT','TAKE OWNERSHIP')=1))
                    THEN 1 ELSE 0 END
                """
            : """
                SELECT NOT EXISTS (
                    SELECT 1 FROM pg_catalog.pg_roles r
                    WHERE (r.rolname=current_user OR pg_catalog.pg_has_role(current_user, r.oid,
                        CASE WHEN current_setting('server_version_num')::int >= 160000 THEN 'SET' ELSE 'MEMBER' END))
                    AND (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole
                        OR pg_catalog.has_database_privilege(r.oid, current_database(), 'CREATE')
                        OR pg_catalog.has_schema_privilege(r.oid, 'public', 'CREATE')
                        OR EXISTS (SELECT 1 FROM pg_catalog.pg_database d WHERE d.datname=current_database() AND pg_catalog.pg_has_role(r.oid,d.datdba,'USAGE'))
                        OR EXISTS (SELECT 1 FROM pg_catalog.pg_namespace n WHERE n.nspname='public' AND pg_catalog.pg_has_role(r.oid,n.nspowner,'USAGE'))
                        OR EXISTS (SELECT 1 FROM pg_catalog.pg_class c WHERE c.relnamespace='public'::regnamespace
                            AND c.relkind IN ('r','p') AND pg_catalog.pg_has_role(r.oid,c.relowner,'USAGE'))))
                """;
        var permitted = await command.ExecuteScalarAsync(ct);
        if (permitted is null or DBNull || !Convert.ToBoolean(permitted, System.Globalization.CultureInfo.InvariantCulture))
            throw new VaultValidationException(VaultAuthorityFailure);
    }

    internal static async Task CheckVaultPermissionsAsync(VaultDbContext db, CancellationToken ct)
    {
        var sql = db.Database.IsSqlServer();
        var tables = db.Model.GetEntityTypes().Select(entity => entity.GetTableName()!).Append("__EFMigrationsHistory").ToHashSet(StringComparer.Ordinal);
        await db.Database.OpenConnectionAsync(ct);
        try
        {
            var connection = db.Database.GetDbConnection();
            await CheckVaultAuthorityAsync(connection, sql ? "SqlServer" : "PostgreSql", ct);
            await using var command = connection.CreateCommand();
            command.CommandText = sql
                ? """
                    SELECT t.name, HAS_PERMS_BY_NAME(o.name,'OBJECT','SELECT'),
                        CASE WHEN HAS_PERMS_BY_NAME(o.name,'OBJECT','INSERT')=1 AND HAS_PERMS_BY_NAME(o.name,'OBJECT','UPDATE')=1
                            AND HAS_PERMS_BY_NAME(o.name,'OBJECT','DELETE')=1 THEN 1 ELSE 0 END,
                        CASE WHEN t.name='__EFMigrationsHistory' AND HAS_PERMS_BY_NAME(o.name,'OBJECT','INSERT')=0
                            AND HAS_PERMS_BY_NAME(o.name,'OBJECT','UPDATE')=0 AND HAS_PERMS_BY_NAME(o.name,'OBJECT','DELETE')=0
                            AND HAS_PERMS_BY_NAME(o.name,'OBJECT','ALTER')=0
                            AND NOT EXISTS (SELECT 1 FROM sys.columns col WHERE col.object_id=t.object_id
                                AND ISNULL(HAS_PERMS_BY_NAME(o.name,'OBJECT','UPDATE',col.name,'COLUMN'),1)<>0)
                            THEN 1 ELSE 0 END
                    FROM sys.tables t CROSS APPLY (VALUES ('dbo.'+QUOTENAME(t.name))) o(name)
                    WHERE t.schema_id=SCHEMA_ID('dbo')
                    """
                : """
                    SELECT c.relname, pg_catalog.has_table_privilege(c.oid,'SELECT') AND pg_catalog.has_schema_privilege(c.relnamespace,'USAGE'),
                        pg_catalog.has_table_privilege(c.oid,'INSERT') AND pg_catalog.has_table_privilege(c.oid,'UPDATE') AND pg_catalog.has_table_privilege(c.oid,'DELETE'),
                        CASE WHEN c.relname='__EFMigrationsHistory' THEN NOT EXISTS (
                            SELECT 1 FROM pg_catalog.pg_roles r WHERE (r.rolname=current_user OR pg_catalog.pg_has_role(current_user,r.oid,
                                CASE WHEN current_setting('server_version_num')::int >= 160000 THEN 'SET' ELSE 'MEMBER' END))
                            AND (pg_catalog.has_table_privilege(r.oid,c.oid,'INSERT,UPDATE,DELETE,TRUNCATE')
                                OR pg_catalog.has_any_column_privilege(r.oid,c.oid,'INSERT,UPDATE'))) END
                    FROM pg_catalog.pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','p')
                    """;
            await using var reader = await command.ExecuteReaderAsync(ct);
            while (await reader.ReadAsync(ct))
            {
                var table = reader.GetString(0);
                if (!tables.Remove(table)) continue;
                if (!Granted(1) || (table != "__EFMigrationsHistory" && !Granted(2))) throw new VaultValidationException(VaultTableFailure);
                if (table == "__EFMigrationsHistory" && !Granted(3)) throw new VaultValidationException(VaultHistoryFailure);
            }
            if (tables.Count != 0) throw new VaultValidationException(VaultTableFailure);
            bool Granted(int column) => !reader.IsDBNull(column) && Convert.ToBoolean(reader.GetValue(column), System.Globalization.CultureInfo.InvariantCulture);
        }
        finally { await db.Database.CloseConnectionAsync(); }
    }

    public static async Task CheckPermissionsAsync(AuditDatabaseOptions options, bool writer, CancellationToken ct)
    {
        var connectionString = writer ? options.WriterConnectionString : options.ReaderConnectionString;
        if (!writer && !string.IsNullOrWhiteSpace(options.ReaderWindowsCredentials?.Username))
        {
            if (options.Provider == "SqlServer") connectionString = new SqlConnectionStringBuilder(connectionString) { Pooling = false }.ConnectionString;
            else connectionString = new NpgsqlConnectionStringBuilder(connectionString) { Pooling = false }.ConnectionString;
        }
        await using var connection = Open(options.Provider, connectionString);
        await connection.OpenAsync(ct); await using var command = connection.CreateCommand();
        command.CommandText = options.Provider == "SqlServer"
            ? """
                SELECT HAS_PERMS_BY_NAME('dbo.AuditEvents','OBJECT','INSERT'), HAS_PERMS_BY_NAME('dbo.AuditEvents','OBJECT','SELECT'),
                    HAS_PERMS_BY_NAME('dbo.AuditEvents','OBJECT','UPDATE'), HAS_PERMS_BY_NAME('dbo.AuditEvents','OBJECT','DELETE'),
                    HAS_PERMS_BY_NAME('dbo.AuditEvents','OBJECT','ALTER'),
                    CASE WHEN HAS_PERMS_BY_NAME('dbo.AuditEvents','OBJECT','CONTROL')=1
                        OR HAS_PERMS_BY_NAME('dbo','SCHEMA','ALTER')=1 OR HAS_PERMS_BY_NAME('dbo','SCHEMA','CONTROL')=1
                        OR HAS_PERMS_BY_NAME(DB_NAME(),'DATABASE','CONTROL')=1
                        OR EXISTS (SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.AuditEvents')
                            AND HAS_PERMS_BY_NAME('dbo.AuditEvents','OBJECT','UPDATE',name,'COLUMN')=1)
                        THEN 1 ELSE 0 END
                """
            : """
                SELECT pg_catalog.has_table_privilege('public.audit_events','INSERT'),
                    pg_catalog.has_table_privilege('public.audit_events','SELECT'),
                    pg_catalog.has_table_privilege('public.audit_events','UPDATE'),
                    pg_catalog.has_table_privilege('public.audit_events','DELETE'),
                    pg_catalog.has_table_privilege('public.audit_events','TRUNCATE'),
                    EXISTS (
                        SELECT 1 FROM pg_catalog.pg_roles r
                        WHERE (r.rolname=current_user OR pg_catalog.pg_has_role(current_user, r.oid,
                            CASE WHEN current_setting('server_version_num')::int >= 160000 THEN 'SET' ELSE 'MEMBER' END))
                        AND (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole
                            OR pg_catalog.has_table_privilege(r.oid,'public.audit_events','UPDATE,DELETE,TRUNCATE,TRIGGER')
                            OR pg_catalog.has_any_column_privilege(r.oid,'public.audit_events','UPDATE')
                            OR pg_catalog.has_schema_privilege(r.oid,'public','CREATE')
                            OR pg_catalog.has_database_privilege(r.oid,current_database(),'CREATE')
                            OR EXISTS (SELECT 1 FROM pg_catalog.pg_database d WHERE d.datname=current_database()
                                AND pg_catalog.pg_has_role(r.oid,d.datdba,'USAGE'))
                            OR EXISTS (SELECT 1 FROM pg_catalog.pg_namespace n WHERE n.nspname='public'
                                AND pg_catalog.pg_has_role(r.oid,n.nspowner,'USAGE'))
                            OR EXISTS (SELECT 1 FROM pg_catalog.pg_class c WHERE c.oid='public.audit_events'::regclass
                                AND pg_catalog.pg_has_role(r.oid,c.relowner,'USAGE'))))
                """;
        await using var reader = await command.ExecuteReaderAsync(ct); if (!await reader.ReadAsync(ct)) throw new InvalidOperationException();
        var permissions = Enumerable.Range(0, 6).Select(i => reader.IsDBNull(i) ? (bool?)null : Convert.ToBoolean(reader.GetValue(i), System.Globalization.CultureInfo.InvariantCulture)).ToArray();
        ValidateAuditPermissions(permissions, writer);
    }

    public static void ValidateAuditPermissions(IReadOnlyList<bool?> permissions, bool writer)
    {
        // INSERT and SELECT may belong to one service identity. Unknown permissions
        // fail closed, and UPDATE/DELETE/ALTER (or TRUNCATE), column UPDATE
        // and the checked administrative privileges are never allowed.
        if (permissions.Count != 6 || permissions.Any(x => x is null)
            || permissions[writer ? 0 : 1] != true || permissions.Skip(2).Any(x => x != false))
            throw new InvalidOperationException("Audit identity has invalid privileges.");
    }
}
