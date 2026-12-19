using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Valvra.Infrastructure.Auditing;
using Valvra.Infrastructure.Configuration;
using Valvra.Infrastructure.Security;
using Valvra.Web.Administration;
using Valvra.Web.Setup;
using Xunit;

namespace Valvra.Tests;

public sealed class SecurityAdvisoryTests
{
    private const string Endpoint = "/api/settings/security-advisories";
    private static DatabaseSetupInput Database(string name) => new() { Server = "synthetic.example.test", Database = name };

    private static SecurityAdvisory[] DatabaseWarnings(SetupRequest request)
    {
        var settings = SetupValidator.Build(request);
        return SecurityAdvisories.Read(settings.VaultDatabase, settings.AuditDatabase, settings.KeyProtection, settings.Integrity)
            .Where(item => item.Target is "Vault" or "Audit" or "AuditReader" or "AuditWriter").ToArray();
    }

    [Fact]
    public void OnlyEffectiveRuntimeConnectionsAreAssessed()
    {
        var request = new SetupRequest
        {
            Vault = Database("vault"), AuditWriter = Database("audit"),
            AuditReader = new() { TrustServerCertificate = true },
            AuditReaderWindowsCredentials = new() { Username = "unused", Password = "unused" },
            ProvisionSchemas = true, VaultProvisioning = new() { Authentication = "Password", Password = "temporary" }
        };
        request.Vault.MultiSubnetFailover = true;
        request.Vault.Password = "ignored";
        request.Vault.Server = "example;TrustServerCertificate=true";
        Assert.Empty(DatabaseWarnings(request));

        request.AuditWriter.TrustServerCertificate = true;
        request.AuditWriter.Authentication = "Password";
        request.AuditWriter.Username = "synthetic";
        request.AuditWriter.Password = "synthetic;Password=other";
        Assert.Equal([new("TrustServerCertificate", "Audit"), new("StoredDatabasePassword", "Audit")], DatabaseWarnings(request));

        request.UseSeparateAuditReader = true;
        request.AuditReader = Database("audit");
        request.AuditReaderWindowsCredentials = new() { Username = "reader", Password = "synthetic" };
        Assert.Equal([new("TrustServerCertificate", "AuditWriter"), new("StoredDatabasePassword", "AuditWriter"),
            new("StoredWindowsPassword", "AuditReader")], DatabaseWarnings(request));
        request.AuditReaderWindowsCredentials = null;
        request.AuditWriter = Database("audit");
        request.AuditReader.TrustServerCertificate = true;
        Assert.Equal(new("TrustServerCertificate", "AuditReader"), Assert.Single(DatabaseWarnings(request)));
    }

    [Fact]
    public void PostgreSqlPasswordAndIntegratedSecurityHaveDifferentAdvice()
    {
        var request = new SetupRequest { Vault = Database("vault"), AuditWriter = Database("audit") };
        request.Vault.Provider = request.AuditWriter.Provider = "PostgreSql";
        request.Vault.Username = "mapped-role";
        Assert.Empty(DatabaseWarnings(request));
        request.Vault.Authentication = "Password";
        request.Vault.Password = "synthetic";
        Assert.Equal(new("StoredDatabasePassword", "Vault"), Assert.Single(DatabaseWarnings(request)));
    }

    [Fact]
    public void StrictSqlServerValidationAndUnreadableSettingsDoNotProduceMisleadingResults()
    {
        var vault = new VaultDatabaseOptions { ConnectionString = "Server=synthetic;Encrypt=Strict;TrustServerCertificate=true" };
        var audit = new AuditDatabaseOptions { WriterConnectionString = "Server=synthetic;Encrypt=true;TrustServerCertificate=true",
            ReaderConnectionString = "unexpected-synthetic-option=value" };
        var items = SecurityAdvisories.Read(vault, audit, new(), new());
        Assert.DoesNotContain(items, x => x.Target == "Vault");
        Assert.Contains(new("TrustServerCertificate", "AuditWriter"), items);
        Assert.Contains(new("DatabaseUnavailable", "AuditReader"), items);
        Assert.DoesNotContain("synthetic", JsonSerializer.Serialize(items));
    }

    [Fact]
    public void IncompleteConfigurationKeepsKnownFindingsWhenCertificateInspectionFails()
    {
        // The wizard can receive incomplete JSON before mandatory validation succeeds.
        var keys = JsonSerializer.Deserialize<KeyProtectionOptions>("""{"ActiveThumbprint":null}""")!;
        var vault = new VaultDatabaseOptions { Provider = "unknown", ConnectionString = "unreadable" };
        var audit = new AuditDatabaseOptions { WriterConnectionString = "Server=synthetic;Password=synthetic-secret" };
        audit.ReaderConnectionString = audit.WriterConnectionString;

        var items = SecurityAdvisories.Read(vault, audit, keys, new());

        Assert.Contains(new("DatabaseUnavailable", "Vault"), items);
        Assert.Contains(new("StoredDatabasePassword", "Audit"), items);
        Assert.Contains(new("CertificateUnavailable", "Certificates"), items);
        Assert.DoesNotContain("synthetic", JsonSerializer.Serialize(items));
    }

    [Theory]
    [InlineData("Expiring", true, "CertificateExpiring")]
    [InlineData("Expired", true, "CertificateInvalid")]
    [InlineData("NotYetValid", true, "CertificateInvalid")]
    [InlineData("Missing", null, "CertificateMissing")]
    [InlineData("Ambiguous", null, "CertificateMissing")]
    [InlineData("Unavailable", null, "CertificateUnavailable")]
    [InlineData("NotAssessed", null, "CertificateUnavailable")]
    [InlineData("Present", false, "PrivateKeyMissing")]
    [InlineData("Present", true, null)]
    public void OnlyActiveCertificateFindingsAreReported(string status, bool? hasKey, string? code)
    {
        var row = new CertificateStatusView("Audit", "synthetic", true, status, HasPrivateKey: hasKey);
        Assert.Equal(code is null ? null : new SecurityAdvisory(code, "AuditSigning"), SecurityAdvisories.ForCertificate(row));
        Assert.Null(SecurityAdvisories.ForCertificate(row with { Active = false }));
    }

    [Fact]
    public async Task ValidationReturnsSeparateAdviceWithoutDisclosingSecretsOrBypassingRequiredChecks()
    {
        await using var host = new TestWebHost();
        using var client = host.Client("user");
        await host.AddCsrfAsync(client);
        var store = host.Services.GetRequiredService<SetupConfigurationStore>();
        var code = store.Initialize();
        client.DefaultRequestHeaders.Add("X-SETUP-TOKEN", code);
        // Force a local configuration failure before any external connection is attempted.
        var request = new SetupRequest { AllowedHosts = "*", Vault = Database("vault"), AuditWriter = Database("audit") };
        request.Vault.TrustServerCertificate = true;
        request.Vault.Authentication = "Password";
        request.Vault.Username = "synthetic-user";
        request.Vault.Password = "synthetic-password";
        using var response = await client.PostAsJsonAsync("/api/setup/validate", request);
        response.EnsureSuccessStatusCode();
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.False(body.GetProperty("passed").GetBoolean());
        Assert.False(Assert.Single(body.GetProperty("checks").EnumerateArray()).GetProperty("passed").GetBoolean());
        var items = body.GetProperty("advisories");
        Assert.Contains(items.EnumerateArray(), x => x.GetProperty("code").GetString() == "TrustServerCertificate");
        Assert.Contains(items.EnumerateArray(), x => x.GetProperty("code").GetString() == "StoredDatabasePassword");
        Assert.DoesNotContain("synthetic", items.GetRawText());
        Assert.DoesNotContain(request.Vault.Password, body.GetRawText());
        Assert.DoesNotContain(code, body.GetRawText());
        Assert.Equal(HttpStatusCode.BadRequest, (await client.PostAsJsonAsync("/api/setup/finish", request)).StatusCode);
        Assert.True(store.ValidateToken(code));
        Assert.False(store.HasSettings);
    }

    [Theory]
    [InlineData(32)]
    [InlineData(64)]
    public async Task AdministrationRequiresCurrentRolesAndReturnsOnlyCodesForRunningSettings(int role)
    {
        await using var host = new TestWebHost();
        using var admin = host.Client("user");
        using var other = host.Client("outsider");
        using var anonymous = host.Client(null);
        await host.AddCsrfAsync(admin);
        var vault = host.Services.GetRequiredService<VaultDatabaseOptions>();
        vault.ConnectionString = "Server=synthetic;Database=synthetic-vault;User ID=synthetic-user;Password=synthetic-secret;TrustServerCertificate=true";
        Assert.Equal(HttpStatusCode.Unauthorized, (await anonymous.GetAsync(Endpoint)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await other.GetAsync(Endpoint)).StatusCode);
        (await admin.PostAsJsonAsync("/api/settings/roles", new { provider = "ad", subjectId = "outsider", kind = 0, roles = role, revision = 0 })).EnsureSuccessStatusCode();
        using var response = await other.GetAsync(Endpoint);
        response.EnsureSuccessStatusCode();
        Assert.True(response.Headers.CacheControl?.NoStore);
        var rows = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.DoesNotContain("synthetic", rows.GetRawText());
        Assert.All(rows.EnumerateArray(), row => Assert.Equal(["code", "target"], row.EnumerateObject().Select(x => x.Name).Order()));
        Assert.Contains(rows.EnumerateArray(), row => row.GetProperty("code").GetString() == "TrustServerCertificate");
        Assert.Contains(rows.EnumerateArray(), row => row.GetProperty("code").GetString() == "StoredDatabasePassword");
        vault.ConnectionString = "Server=synthetic;Database=synthetic-vault;Integrated Security=true;TrustServerCertificate=false";
        var updated = await other.GetFromJsonAsync<JsonElement>(Endpoint);
        Assert.DoesNotContain(updated.EnumerateArray(), row => row.GetProperty("target").GetString() == "Vault");
        (await admin.PostAsJsonAsync("/api/settings/roles", new { provider = "ad", subjectId = "outsider", kind = 0, roles = 0, revision = 1 })).EnsureSuccessStatusCode();
        Assert.Equal(HttpStatusCode.Forbidden, (await other.GetAsync(Endpoint)).StatusCode);
    }
}
