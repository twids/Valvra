using Microsoft.Data.SqlClient;
using Npgsql;
using Valvra.Infrastructure.Auditing;
using Valvra.Infrastructure.Configuration;
using Valvra.Infrastructure.Security;

namespace Valvra.Web.Administration;

// Only fixed codes leave the server. Never include a connection string, account,
// thumbprint or exception text in an advisory.
internal sealed record SecurityAdvisory(string Code, string Target);

internal static class SecurityAdvisories
{
    public static IReadOnlyList<SecurityAdvisory> Read(VaultDatabaseOptions vault, AuditDatabaseOptions audit,
        KeyProtectionOptions keys, IntegrityOptions integrity)
    {
        var items = new List<SecurityAdvisory>();
        CheckDatabase(items, "Vault", vault.Provider, vault.ConnectionString);
        var separateReader = audit.ReaderConnectionString != audit.WriterConnectionString
            || !string.IsNullOrWhiteSpace(audit.ReaderWindowsCredentials?.Username);
        CheckDatabase(items, separateReader ? "AuditWriter" : "Audit", audit.Provider, audit.WriterConnectionString);
        if (separateReader)
            CheckDatabase(items, "AuditReader", audit.Provider, audit.ReaderConnectionString);
        if (!string.IsNullOrWhiteSpace(audit.ReaderWindowsCredentials?.Username)
            && !string.IsNullOrEmpty(audit.ReaderWindowsCredentials.Password))
            items.Add(new("StoredWindowsPassword", "AuditReader"));

        // Advisory metadata is independent of the mandatory key and permission tests.
        // An unavailable certificate store must never prevent completing setup.
        try
        {
            foreach (var certificate in CertificateStatus.Read(keys, audit, integrity, activeOnly: true))
                if (ForCertificate(certificate) is { } item) items.Add(item);
        }
        catch (Exception)
        {
            items.Add(new("CertificateUnavailable", "Certificates"));
        }
        return items;
    }

    private static void CheckDatabase(List<SecurityAdvisory> items, string target, string provider, string connection)
    {
        try
        {
            bool storesPassword;
            if (string.IsNullOrWhiteSpace(connection))
            {
                items.Add(new("DatabaseUnavailable", target));
                return;
            }
            if (provider == "SqlServer")
            {
                var sql = new SqlConnectionStringBuilder(connection);
                // Strict always enforces certificate verification, even with the legacy flag set.
                if (sql.TrustServerCertificate && sql.Encrypt != SqlConnectionEncryptOption.Strict)
                    items.Add(new("TrustServerCertificate", target));
                storesPassword = !string.IsNullOrEmpty(sql.Password);
            }
            else if (provider == "PostgreSql")
                storesPassword = !string.IsNullOrEmpty(new NpgsqlConnectionStringBuilder(connection).Password);
            else
            {
                items.Add(new("DatabaseUnavailable", target));
                return;
            }
            if (storesPassword) items.Add(new("StoredDatabasePassword", target));
        }
        catch (Exception)
        {
            // A malformed option must not hide findings for the other connections.
            items.Add(new("DatabaseUnavailable", target));
        }
    }

    internal static SecurityAdvisory? ForCertificate(CertificateStatusView certificate)
    {
        if (!certificate.Active) return null;
        var code = certificate.Status switch
        {
            "Missing" or "Ambiguous" or "Unconfigured" => "CertificateMissing",
            "Expired" or "NotYetValid" => "CertificateInvalid",
            _ when certificate.HasPrivateKey == false => "PrivateKeyMissing",
            "Expiring" => "CertificateExpiring",
            "Present" => null,
            _ => "CertificateUnavailable"
        };
        return code is null ? null : new(code, certificate.Purpose == "Audit" ? "AuditSigning" : certificate.Purpose);
    }
}
