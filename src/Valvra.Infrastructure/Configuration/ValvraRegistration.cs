using Microsoft.Data.SqlClient;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Npgsql;
using Valvra.Core;
using Valvra.Infrastructure.Auditing;
using Valvra.Infrastructure.Authorization;
using Valvra.Infrastructure.Data;
using Valvra.Infrastructure.Identity;
using Valvra.Infrastructure.Security;
using Valvra.Infrastructure.Services;

namespace Valvra.Infrastructure.Configuration;

public sealed class VaultDatabaseOptions
{
    public string Provider { get; set; } = "SqlServer";
    public string ConnectionString { get; set; } = "";
}

public static class ValvraRegistration
{
    public static IServiceCollection AddValvra(this IServiceCollection services, IConfiguration configuration, ProviderRegistry? modules = null)
    {
        modules ??= ProviderRegistry.BuiltIn();
        var identity = configuration.GetSection("Identity").Get<IdentitySelection>() ?? new(); modules.Validate(identity);
        services.AddSingleton(modules); services.AddSingleton(identity);
        var database = configuration.GetSection("VaultDatabase").Get<VaultDatabaseOptions>() ?? new();
        var audit = configuration.GetSection("AuditDatabase").Get<AuditDatabaseOptions>() ?? new();
        // Apply the same transport and authentication policy to settings saved by earlier versions.
        if (database.Provider == "PostgreSql") database.ConnectionString = PostgreSqlConnection(new(database.ConnectionString));
        if (audit.Provider == "PostgreSql")
        {
            audit.WriterConnectionString = PostgreSqlConnection(new(audit.WriterConnectionString));
            audit.ReaderConnectionString = PostgreSqlConnection(new(audit.ReaderConnectionString));
        }
        var keys = configuration.GetSection("KeyProtection").Get<KeyProtectionOptions>() ?? new();
        var ad = configuration.GetSection("ActiveDirectory").Get<ActiveDirectoryOptions>() ?? new();
        var ldap = configuration.GetSection("LdapTests").Get<LdapTestOptions>() ?? new();
        var integrity = configuration.GetSection("Integrity").Get<IntegrityOptions>() ?? new();
        services.AddSingleton(database); services.AddSingleton(audit); services.AddSingleton(keys);
        services.AddSingleton(ad); services.AddSingleton(ldap); services.AddSingleton(TimeProvider.System);
        services.AddSingleton(new DirectoryConfiguration(ad));
        services.AddSingleton(integrity);
        services.AddSingleton<IIntegritySigner, CertificateIntegritySigner>();
        services.AddSingleton<IIntegrityCheckpointStore>(_ => new FileIntegrityCheckpointStore(Path.Combine(
            Environment.GetEnvironmentVariable("VALVRA_CONFIG_DIR") ?? Path.Combine(AppContext.BaseDirectory, "App_Data"), "Integrity")));
        services.AddScoped<VaultIntegrity>();
        services.AddDbContext<VaultDbContext>(options =>
        {
            switch (database.Provider)
            {
                case "SqlServer": options.UseSqlServer(database.ConnectionString, sql => sql.MigrationsAssembly("Valvra.Migrations.SqlServer")); break;
                case "PostgreSql": options.UseNpgsql(database.ConnectionString, sql => sql.MigrationsAssembly("Valvra.Migrations.PostgreSql")); break;
                default: throw new InvalidOperationException("Unsupported vault database provider.");
            }
        });
        services.AddSingleton<IIdentityProvider>(sp => modules.Login(identity.LoginProviderId).Create(sp));
        services.AddScoped<IDirectoryProvider>(sp => modules.Directory(identity.DirectoryProviderId).Create(sp.GetRequiredService<DirectoryConfiguration>().Current));
        services.AddScoped<GlobalRoleService>();
        services.AddScoped<ICredentialTester>(_ => OperatingSystem.IsWindows()
            ? new LdapCredentialTester(ldap) : throw new PlatformNotSupportedException("LDAP test implementation requires Windows."));
        services.AddSingleton<IKeyProtector, CertificateKeyProtector>();
        services.AddSingleton<ISecretCipher, EnvelopeCipher>();
        services.AddSingleton<IAuditSigner, CertificateAuditSigner>();
        services.AddScoped<IAuditTransport, DatabaseAuditTransport>();
        services.AddScoped<IAuditReader, AuditReader>(); services.AddScoped<AuditService>();
        services.AddScoped<AccessService>(); services.AddScoped<VaultOperations>(); services.AddScoped<VaultService>();
        services.AddScoped<KeyRotationService>();
        services.AddSingleton<CredentialTestThrottle>(); services.AddScoped<CredentialTestService>();
        return services;
    }

    public static bool IsPostgreSqlHost(string? host) =>
        !string.IsNullOrWhiteSpace(host) && host.Split(',').All(value => Uri.CheckHostName(value.Trim()) != UriHostNameType.Unknown);

    public static string PostgreSqlConnection(NpgsqlConnectionStringBuilder connection)
    {
        if (!IsPostgreSqlHost(connection.Host) || connection.SslMode != SslMode.VerifyFull)
            throw new InvalidOperationException("PostgreSQL requires a network host and SSL Mode=VerifyFull.");
        // Npgsql 10 otherwise prefers GSS session encryption over certificate-verified TLS.
        // GSS/SSPI authentication can still run inside that TLS connection.
        connection.GssEncryptionMode = GssEncryptionMode.Disable;
        connection.SearchPath = "public";
        var allowed = string.IsNullOrEmpty(connection.Password) ? "GSS,SSPI" : "Password,MD5,ScramSHA256";
        if (string.IsNullOrWhiteSpace(connection.RequireAuth)) connection.RequireAuth = allowed;
        else if (connection.RequireAuth.Split(',', StringSplitOptions.TrimEntries)
            .Except(allowed.Split(','), StringComparer.OrdinalIgnoreCase).Any())
            throw new InvalidOperationException("PostgreSQL authentication must match the configured credentials.");
        return connection.ConnectionString;
    }

    public static void ValidateProduction(IConfiguration configuration)
    {
        ProviderRegistry.BuiltIn().Validate(configuration.GetSection("Identity").Get<IdentitySelection>() ?? new());
        var vault = configuration.GetSection("VaultDatabase").Get<VaultDatabaseOptions>() ?? new();
        var audit = configuration.GetSection("AuditDatabase").Get<AuditDatabaseOptions>() ?? new();
        var ad = configuration.GetSection("ActiveDirectory").Get<ActiveDirectoryOptions>() ?? new();
        var keys = configuration.GetSection("KeyProtection").Get<KeyProtectionOptions>() ?? new();
        var integrity = configuration.GetSection("Integrity").Get<IntegrityOptions>() ?? new();
        if (integrity.InstallationId == Guid.Empty || audit.InstallationId != integrity.InstallationId
            || string.IsNullOrWhiteSpace(integrity.SigningCertificateThumbprint)
            || new[] { keys.ActiveThumbprint, audit.SigningCertificateThumbprint, integrity.SigningCertificateThumbprint }
                .Select(x => x.Replace(" ", "", StringComparison.Ordinal).ToUpperInvariant()).Distinct().Count() != 3)
            throw new InvalidOperationException("Configure installation identity and three separate encryption, audit and integrity certificates.");
        var vaultName = DatabaseName(vault.Provider, vault.ConnectionString);
        var auditName = DatabaseName(audit.Provider, audit.WriterConnectionString);
        var readName = DatabaseName(audit.Provider, audit.ReaderConnectionString);
        if (vaultName == auditName || auditName != readName)
            throw new InvalidOperationException("Vault and audit databases must be separate; audit reader and writer must target the same audit database.");
        if (string.IsNullOrWhiteSpace(ad.Server) || string.IsNullOrWhiteSpace(ad.BaseDn)
            || string.IsNullOrWhiteSpace(keys.ActiveThumbprint) || string.IsNullOrWhiteSpace(audit.SigningCertificateThumbprint)
            || keys.ActiveThumbprint.Replace(" ", "", StringComparison.Ordinal).Equals(audit.SigningCertificateThumbprint.Replace(" ", "", StringComparison.Ordinal), StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("Configure AD groups and separate encryption/audit signing certificates.");
        if (configuration["AllowedHosts"] is not { Length: > 0 } hosts || hosts.Contains('*'))
            throw new InvalidOperationException("Configure explicit AllowedHosts.");
    }

    private static string DatabaseName(string provider, string connectionString)
    {
        if (string.IsNullOrWhiteSpace(connectionString)) throw new InvalidOperationException("Database connection is not configured.");
        if (provider == "SqlServer")
        {
            var builder = new SqlConnectionStringBuilder(connectionString);
            if (string.IsNullOrWhiteSpace(builder.InitialCatalog)
                || !(builder.Encrypt.Equals(SqlConnectionEncryptOption.Mandatory) || builder.Encrypt.Equals(SqlConnectionEncryptOption.Strict)))
                throw new InvalidOperationException("SQL Server requires an explicit database and encryption.");
            return "sql|" + builder.DataSource.ToUpperInvariant() + "|" + builder.InitialCatalog.ToUpperInvariant();
        }
        if (provider == "PostgreSql")
        {
            var builder = new NpgsqlConnectionStringBuilder(connectionString);
            if (string.IsNullOrWhiteSpace(builder.Database))
                throw new InvalidOperationException("PostgreSQL requires an explicit database.");
            PostgreSqlConnection(builder);
            return "pg|" + builder.Host?.ToUpperInvariant() + "|" + builder.Port + "|" + builder.Database;
        }
        throw new InvalidOperationException("Unsupported database provider.");
    }
}
