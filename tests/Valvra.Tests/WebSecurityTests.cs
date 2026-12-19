using System.Net;
using System.Net.Http.Json;
using System.Security.Claims;
using System.Text.Encodings.Web;
using System.Text.Json;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Valvra.Core;
using Valvra.Infrastructure.Data;
using Valvra.Infrastructure.Auditing;
using Valvra.Infrastructure.Security;
using Valvra.Web.Setup;
using Xunit;

namespace Valvra.Tests;

public sealed class WebSecurityTests
{
    [Fact]
    public async Task LdapProfilesRequireACurrentDirectoryIdentityAndVerifiedVault()
    {
        await using var host = new TestWebHost();
        using var client = host.Client("user");
        var profiles = host.Services.GetRequiredService<Valvra.Infrastructure.Identity.LdapTestOptions>();
        profiles.Profiles = [new() { Id = "default", Name = "Example", Server = "private.example.test", Domain = "private-domain" }];
        var response = await client.GetStringAsync("/api/ldap-profiles");
        Assert.Contains("Example", response);
        Assert.DoesNotContain("private", response);

        var directory = Assert.IsType<FakeDirectory>(host.Services.GetRequiredService<IDirectoryProvider>());
        directory.IsEnabled = false;
        using var denied = await client.GetAsync("/api/ldap-profiles");
        Assert.Equal(HttpStatusCode.Forbidden, denied.StatusCode);
        Assert.DoesNotContain("Example", await denied.Content.ReadAsStringAsync());
        Assert.Contains(host.Transport.Events, x => x.Action == "Identity.Rejected");

        directory.IsEnabled = true;
        using var scope = host.Services.CreateScope();
        var checkpoints = Assert.IsType<MemoryCheckpointStore>(scope.ServiceProvider.GetRequiredService<IIntegrityCheckpointStore>());
        checkpoints.Value = null;
        Assert.Equal(HttpStatusCode.ServiceUnavailable, (await client.GetAsync("/api/ldap-profiles")).StatusCode);
    }

    [Fact]
    public async Task DiagnosticCorrelationIsServerGeneratedAndMatchesErrorBody()
    {
        await using var host = new TestWebHost();
        using var client = host.Client("outsider");
        client.DefaultRequestHeaders.Add("X-Correlation-ID", "untrusted-client-value");
        using var denied = await client.GetAsync("/api/health");
        Assert.Equal(HttpStatusCode.Forbidden, denied.StatusCode);
        var correlation = Assert.Single(denied.Headers.GetValues("X-Correlation-ID"));
        Assert.NotEqual("untrusted-client-value", correlation);
        using var json = JsonDocument.Parse(await denied.Content.ReadAsStringAsync());
        Assert.Equal(correlation, json.RootElement.GetProperty("correlationId").GetString());
        using var anonymous = host.Client(null);
        using var challenge = await anonymous.GetAsync("/api/resources");
        Assert.Equal(HttpStatusCode.Unauthorized, challenge.StatusCode);
        Assert.NotEmpty(Assert.Single(challenge.Headers.GetValues("X-Correlation-ID")));
    }

    [Fact]
    public async Task DeepLinksRequireAuthenticationAndDoNotRewriteApiOrStaticRoutes()
    {
        await using var host = new TestWebHost(); using var anonymous = host.Client(null); using var authenticated = host.Client("user");
        foreach (var path in new[] { "/resources", "/resources/99999999-9999-9999-9999-999999999999", "/groups", "/groups/99999999-9999-9999-9999-999999999999",
            "/groups/99999999-9999-9999-9999-999999999999/resources/88888888-8888-8888-8888-888888888888", "/licenses", "/audit", "/settings" })
        {
            Assert.Equal(HttpStatusCode.Unauthorized, (await anonymous.GetAsync(path)).StatusCode);
            using var page = await authenticated.GetAsync(path);
            Assert.Equal(HttpStatusCode.OK, page.StatusCode);
            Assert.Equal("text/html", page.Content.Headers.ContentType!.MediaType);
            Assert.Contains("/js/navigation.js", await page.Content.ReadAsStringAsync());
            Assert.Contains("no-store", page.Headers.CacheControl!.ToString());
        }
        Assert.Equal(HttpStatusCode.NotFound, (await authenticated.GetAsync("/api/not-a-real-endpoint")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await authenticated.GetAsync("/js/not-a-real-file.js")).StatusCode);
    }

    [Fact]
    public async Task ReconfigurationCannotStartWithoutTheInstalledCheckpoint()
    {
        if (!OperatingSystem.IsWindows()) return;
        await using var host = new TestWebHost();
        using var client = host.Client("user");
        await host.AddCsrfAsync(client);
        var store = host.Services.GetRequiredService<SetupConfigurationStore>();
        var original = new InstallationSettings { Integrity = new() { InstallationId = Guid.NewGuid() } };
        store.Save(original);
        var token = store.Initialize();
        client.DefaultRequestHeaders.Add("X-SETUP-TOKEN", token);
        foreach (var endpoint in new[] { "validate", "finish" })
        {
            using var response = await client.PostAsJsonAsync("/api/setup/" + endpoint, new SetupRequest());
            Assert.Equal(HttpStatusCode.ServiceUnavailable, response.StatusCode);
            Assert.False(store.HasCheckpoint);
            Assert.True(store.ValidateToken(token));
            Assert.Equal(original.Integrity.InstallationId, store.ReadSettings()!.Integrity.InstallationId);
        }
    }

    [Fact]
    public async Task SetupRequiresPrivateBootstrapCodeEvenWithAuthenticatedCsrf()
    {
        await using var host = new TestWebHost(); using var client = host.Client("user");
        await host.AddCsrfAsync(client);
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync("/api/setup/validate", new SetupRequest())).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync("/api/setup/draft", new SetupDraft())).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync("/api/setup/draft/load", new { })).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync("/api/setup/test-databases", new SetupRequest())).StatusCode);
        client.DefaultRequestHeaders.Add("X-SETUP-TOKEN", new string('0', 64));
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync("/api/setup/test-databases", new SetupRequest())).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync("/api/setup/finish", new SetupRequest())).StatusCode);
    }

    [Theory]
    [InlineData(false, false, 2)]
    [InlineData(true, false, 3)]
    [InlineData(false, true, 4)]
    [InlineData(true, true, 5)]
    public async Task DatabaseTestChecksSelectedConnectionsWithoutDirectoryCertificatesOrProvisioning(bool separateReader, bool provision, int expectedChecks)
    {
        await using var host = new TestWebHost(); using var client = host.Client("user");
        var store = host.Services.GetRequiredService<SetupConfigurationStore>();
        var token = store.Initialize();
        client.DefaultRequestHeaders.Add("X-SETUP-TOKEN", token);
        var request = new SetupRequest { UseSeparateAuditReader = separateReader, ProvisionSchemas = provision };
        // Invalid connection settings fail immediately without any network access.
        // Every selected account still gets its own result, with no AD/certificate prerequisite.
        Assert.Equal(HttpStatusCode.BadRequest, (await client.PostAsJsonAsync("/api/setup/test-databases", request)).StatusCode);
        await host.AddCsrfAsync(client);
        client.DefaultRequestHeaders.Add("X-Valvra-Language", "en");
        var auditBefore = host.Transport.Events.ToArray();
        using var response = await client.PostAsJsonAsync("/api/setup/test-databases", request);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        using var body = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
        Assert.False(body.RootElement.GetProperty("passed").GetBoolean());
        var checks = body.RootElement.GetProperty("checks").EnumerateArray().ToArray();
        Assert.Equal(expectedChecks, checks.Length);
        Assert.All(checks, check =>
        {
            Assert.False(check.GetProperty("passed").GetBoolean());
            Assert.StartsWith("Could not connect.", check.GetProperty("message").GetString());
            Assert.NotEmpty(check.GetProperty("details").GetString()!);
        });
        Assert.True(store.ValidateToken(token)); Assert.False(store.HasSettings); Assert.False(store.HasCheckpoint);
        Assert.Equal(auditBefore, host.Transport.Events.ToArray());
    }

    [Fact]
    public async Task SetupDraftRequiresCsrfAndCodeAndResumesWithoutValidation()
    {
        if (!OperatingSystem.IsWindows()) return;
        await using var host = new TestWebHost(); using var client = host.Client("user");
        var store = host.Services.GetRequiredService<SetupConfigurationStore>();
        var code = store.Initialize(); client.DefaultRequestHeaders.Add("X-SETUP-TOKEN", code);
        var draft = new SetupDraft { Step = 1, Fields = new() { ["hosts"] = "", ["vaultServer"] = "partial", ["vaultPassword"] = "excluded" } };
        Assert.Equal(HttpStatusCode.BadRequest, (await client.PostAsJsonAsync("/api/setup/draft", draft)).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await client.PostAsJsonAsync("/api/setup/draft/load", new { })).StatusCode);
        await host.AddCsrfAsync(client);
        using var saved = await client.PostAsJsonAsync("/api/setup/draft", draft);
        Assert.Equal(HttpStatusCode.OK, saved.StatusCode);
        using var loaded = await client.PostAsJsonAsync("/api/setup/draft/load", new { });
        Assert.Equal(HttpStatusCode.OK, loaded.StatusCode); Assert.Contains("no-store", loaded.Headers.CacheControl!.ToString());
        var body = await loaded.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal("partial", body.GetProperty("draft").GetProperty("fields").GetProperty("vaultServer").GetString());
        Assert.False(body.GetProperty("draft").GetProperty("fields").TryGetProperty("vaultPassword", out _));
        Assert.True(store.ValidateToken(code)); Assert.False(store.HasSettings); Assert.False(store.HasCheckpoint);
        client.DefaultRequestHeaders.Remove("X-SETUP-TOKEN");
        client.DefaultRequestHeaders.Add("X-SETUP-TOKEN", new string('0', 64));
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync("/api/setup/draft/load", new { })).StatusCode);
        using var anonymous = host.Client(null);
        Assert.Equal(HttpStatusCode.Unauthorized, (await anonymous.PostAsJsonAsync("/api/setup/draft/load", new { })).StatusCode);
    }

    [Fact]
    public async Task UnauthenticatedApiIsChallenged()
    {
        await using var host = new TestWebHost(); using var client = host.Client(null);
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync("/api/resources")).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.PostAsJsonAsync("/api/setup/test-databases", new SetupRequest())).StatusCode);
    }

    [Fact]
    public async Task HttpIsRejectedAndSecurityHeadersArePresent()
    {
        await using var host = new TestWebHost(); using var client = host.Client("user");
        using var html = await client.GetAsync("/");
        Assert.Equal(HttpStatusCode.OK, html.StatusCode);
        Assert.Contains("no-store", html.Headers.CacheControl!.ToString());
        Assert.Equal("DENY", html.Headers.GetValues("X-Frame-Options").Single());
        Assert.Contains("frame-ancestors 'none'", html.Headers.GetValues("Content-Security-Policy").Single());
        Assert.Contains("object-src 'none'", html.Headers.GetValues("Content-Security-Policy").Single());
        Assert.Equal("same-origin", Assert.Single(html.Headers.GetValues("Cross-Origin-Resource-Policy")));
        Assert.Equal("same-origin", Assert.Single(html.Headers.GetValues("Cross-Origin-Opener-Policy")));
        Assert.Equal(HttpStatusCode.BadRequest, (await client.GetAsync("http://localhost/api/resources")).StatusCode);
    }

    [Fact]
    public async Task BrowserRequestsFromOtherOriginsCannotUseApiEvenWithWindowsSignIn()
    {
        await using var host = new TestWebHost();
        using var client = host.Client("user");
        await host.AddCsrfAsync(client);
        var before = host.Transport.Events.Count;
        foreach (var site in new[] { "cross-site", "same-site" })
        {
            client.DefaultRequestHeaders.Add("Sec-Fetch-Site", site);
            Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/resources")).StatusCode);
            foreach (var path in new[] { "/api/session", "/api/setup/status", "/api/audit/export", "/api/resources" })
                Assert.Equal(HttpStatusCode.Forbidden, (await client.GetAsync(path)).StatusCode);
            Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync("/api/groups", new { name = "Other origin" })).StatusCode);
            client.DefaultRequestHeaders.Remove("Sec-Fetch-Site");
        }
        Assert.Equal(before, host.Transport.Events.Count);
        client.DefaultRequestHeaders.Add("Sec-Fetch-Site", "same-origin");
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/api/resources")).StatusCode);
    }

    [Fact]
    public async Task AuditDownloadRequiresAntiforgeryBeforeRecordingOrSendingData()
    {
        await using var host = new TestWebHost();
        using var client = host.Client("user");
        using var session = await client.GetAsync("/api/session");
        session.EnsureSuccessStatusCode();
        var csrf = (await session.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("csrfToken").GetString();
        var cookie = Assert.Single(session.Headers.GetValues("Set-Cookie"), x => x.StartsWith("__Host-Valvra-CSRF=", StringComparison.Ordinal));
        Assert.Contains("path=/", cookie, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("secure", cookie, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("httponly", cookie, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("samesite=strict", cookie, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("domain=", cookie, StringComparison.OrdinalIgnoreCase);
        foreach (var token in new[] { null, "invalid" })
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, "/api/audit/export");
            if (token is not null) request.Headers.Add("X-CSRF-TOKEN", token);
            using var blocked = await client.SendAsync(request);
            Assert.Equal(HttpStatusCode.BadRequest, blocked.StatusCode);
            Assert.Null(blocked.Content.Headers.ContentDisposition);
        }
        using var otherSession = host.Client("user");
        otherSession.DefaultRequestHeaders.Add("X-CSRF-TOKEN", csrf);
        using var missingCookie = await otherSession.GetAsync("/api/audit/export");
        Assert.Equal(HttpStatusCode.BadRequest, missingCookie.StatusCode);
        using var differentCookie = await otherSession.GetAsync("/api/session");
        differentCookie.EnsureSuccessStatusCode();
        using var mismatch = await otherSession.GetAsync("/api/audit/export");
        Assert.Equal(HttpStatusCode.BadRequest, mismatch.StatusCode);
        Assert.DoesNotContain(host.Transport.Events, x => x.Action == "Audit.Export");
        client.DefaultRequestHeaders.Add("X-CSRF-TOKEN", csrf);
        using var export = await client.GetAsync("/api/audit/export");
        Assert.Equal(HttpStatusCode.OK, export.StatusCode);
        Assert.Equal("attachment", export.Content.Headers.ContentDisposition!.DispositionType);
        Assert.Single(host.Transport.Events, x => x.Action == "Audit.Export");
    }

    [Fact]
    public async Task OversizeBodiesAreRejectedBeforeProcessingSetupImportsOrVaultData()
    {
        await using var host = new TestWebHost();
        using var client = host.Client("user");
        await host.AddCsrfAsync(client);
        var before = host.Transport.Events.Count;
        foreach (var path in new[] { "/api/setup/draft", "/api/imports/batch", "/api/groups" })
        {
            using var body = new StringContent(new string(' ', 2 * 1024 * 1024 + 1), System.Text.Encoding.UTF8, "application/json");
            using var response = await client.PostAsync(path, body);
            Assert.Equal(HttpStatusCode.RequestEntityTooLarge, response.StatusCode);
        }
        Assert.Equal(before, host.Transport.Events.Count);
    }

    [Fact]
    public async Task KestrelAlsoLimitsStreamedRequestsWithoutContentLength()
    {
        await using var host = new TestWebHost(preview: true);
        host.UseKestrel(options => options.Listen(IPAddress.Loopback, 0));
        host.StartServer();
        var address = host.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.Single();
        using var client = new HttpClient(new HttpClientHandler { UseProxy = false })
        {
            BaseAddress = new UriBuilder(address) { Host = "localhost" }.Uri
        };
        var status = await client.GetFromJsonAsync<JsonElement>("/api/setup/status");
        client.DefaultRequestHeaders.Add("X-CSRF-TOKEN", status.GetProperty("csrfToken").GetString());
        using var request = new HttpRequestMessage(HttpMethod.Post, "/api/groups")
        {
            Content = new StringContent(new string(' ', 2 * 1024 * 1024) + "{}", System.Text.Encoding.UTF8, "application/json")
        };
        request.Headers.TransferEncodingChunked = true;
        using var response = await client.SendAsync(request);
        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, response.StatusCode);
        Assert.Empty(host.Transport.Events);
    }

    [Fact]
    public async Task MutationWithoutCsrfCannotCreateGroup()
    {
        await using var host = new TestWebHost(); using var client = host.Client("user");
        var response = await client.PostAsJsonAsync("/api/groups", new { name = "Unauthorized mutation", parentId = (Guid?)null });
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        using var scope = host.Services.CreateScope(); Assert.Empty(await scope.ServiceProvider.GetRequiredService<VaultDbContext>().Groups.ToListAsync());
    }

    [Fact]
    public async Task AuthorizedFlowStoresCiphertextAndAuditsRead()
    {
        await using var host = new TestWebHost(); using var client = host.Client("user");
        await host.AddCsrfAsync(client);
        var group = await PostId(client, "/api/groups", new { name = "Infrastructure", parentId = (Guid?)null });
        var resource = await PostId(client, "/api/resources", new { name = "Domain controller", groupId = group });
        await PostId(client, "/api/grants", new { targetKind = 1, targetId = resource, subjectKind = 0, provider = "ad", subjectId = "user", permissions = 7 });
        var secret = await PostId(client, $"/api/resources/{resource}/secrets", new { title = "Service account", payload = new { username = "service", password = "secret-for-web-test", notes = "private-note" }, ldapProfileId = (string?)null });
        var metadata = await client.GetStringAsync($"/api/resources/{resource}/secrets");
        Assert.DoesNotContain("secret-for-web-test", metadata); Assert.DoesNotContain("envelope", metadata, StringComparison.OrdinalIgnoreCase);
        var revealed = await client.PostAsJsonAsync($"/api/secrets/{secret}/reveal", new { copy = true });
        Assert.Equal(HttpStatusCode.OK, revealed.StatusCode); Assert.Contains("secret-for-web-test", await revealed.Content.ReadAsStringAsync());
        Assert.Contains(host.Transport.Events, x => x.Action == "Secret.Copy");
        using var scope = host.Services.CreateScope();
        var stored = await scope.ServiceProvider.GetRequiredService<VaultDbContext>().SecretVersions.SingleAsync();
        Assert.DoesNotContain("secret-for-web-test", stored.EnvelopeJson); Assert.DoesNotContain("private-note", stored.EnvelopeJson);
    }

    [Fact]
    public async Task OtherIdentityCannotReadByGuessingSecretId()
    {
        await using var host = new TestWebHost(); using var owner = host.Client("user"); await host.AddCsrfAsync(owner);
        var group = await PostId(owner, "/api/groups", new { name = "Group", parentId = (Guid?)null });
        var resource = await PostId(owner, "/api/resources", new { name = "Resource", groupId = group });
        await PostId(owner, "/api/grants", new { targetKind = 1, targetId = resource, subjectKind = 0, provider = "ad", subjectId = "user", permissions = 7 });
        var secret = await PostId(owner, $"/api/resources/{resource}/secrets", new { title = "Account", payload = new { username = "u", password = "p", notes = "n" } });
        using var other = host.Client("outsider"); await host.AddCsrfAsync(other);
        Assert.Equal("[]", await other.GetStringAsync("/api/resources"));
        Assert.Equal(HttpStatusCode.Forbidden, (await other.PostAsJsonAsync($"/api/secrets/{secret}/reveal", new { })).StatusCode);
        Assert.Contains(host.Transport.Events, x => x.Action == "Access.Denied" && x.ActorId == "outsider");
    }

    [Fact]
    public async Task LicenseApiPreservesMetadataAndEnforcesHistoryAndExplicitSecretChanges()
    {
        await using var host = new TestWebHost(); using var owner = host.Client("user"); await host.AddCsrfAsync(owner);
        var group = await PostId(owner, "/api/groups", new { name = "Group", parentId = (Guid?)null });
        var resource = await PostId(owner, "/api/resources", new { name = "Resource", groupId = group });
        await PostId(owner, "/api/grants", new { targetKind = 1, targetId = resource, subjectKind = 0, provider = "ad", subjectId = "user", permissions = 7 });
        var license = await PostId(owner, "/api/licenses", new { resourceId = resource, product = "Product", vendor = "Vendor", purchaseReference = "Reference", seats = 2, secretChange = 1, payload = new { licenseKey = "api-secret-key", notes = "api-private-notes" } });
        var update = new { resourceId = resource, product = "Renamed", vendor = "Vendor", purchaseReference = "Reference", seats = 3, revision = 1 };
        Assert.Equal(HttpStatusCode.OK, (await owner.PostAsJsonAsync($"/api/licenses/{license}/update", update)).StatusCode);
        var metadata = await owner.GetStringAsync($"/api/resources/{resource}/licenses");
        Assert.DoesNotContain("api-secret", metadata); Assert.DoesNotContain("envelope", metadata, StringComparison.OrdinalIgnoreCase);
        var versions = await owner.GetFromJsonAsync<JsonElement>($"/api/licenses/{license}/versions"); Assert.Equal(1, versions.GetArrayLength());
        using var outsider = host.Client("outsider"); await host.AddCsrfAsync(outsider);
        Assert.Equal(HttpStatusCode.Forbidden, (await outsider.GetAsync($"/api/licenses/{license}/versions")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await outsider.PostAsJsonAsync($"/api/licenses/{license}/reveal", new { version = 1 })).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await outsider.PostAsJsonAsync($"/api/licenses/{license}/restore", new { version = 1, revision = 2 })).StatusCode);
        var invalid = new { resourceId = resource, product = "Product", vendor = "Vendor", purchaseReference = "Reference", seats = 3, revision = 2, secretChange = 1, payload = new { licenseKey = "", notes = "" } };
        Assert.Equal(HttpStatusCode.BadRequest, (await owner.PostAsJsonAsync($"/api/licenses/{license}/update", invalid)).StatusCode);
        Assert.Contains("api-secret-key", await (await owner.PostAsJsonAsync($"/api/licenses/{license}/reveal", new { version = 1 })).Content.ReadAsStringAsync());
    }

    private static async Task<Guid> PostId(HttpClient client, string path, object body)
    {
        using var response = await client.PostAsJsonAsync(path, body);
        Assert.True(response.IsSuccessStatusCode, await response.Content.ReadAsStringAsync());
        return (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
    }
}

internal sealed class TestWebHost(bool preview = false) : WebApplicationFactory<Program>
{
    private readonly string setupDirectory = Path.Combine(Path.GetTempPath(), "valvra-setup-tests-" + Guid.NewGuid());
    // Keep one anchor open, but give every request its own connection. Sharing a
    // SqliteConnection instance is unsafe when the UI loads metadata concurrently.
    private readonly SqliteConnection connection = new($"Data Source=valvra_web_{Guid.NewGuid():N};Mode=Memory;Cache=Shared");
    private readonly SpyCipher cipher = new();
    private readonly MemoryCheckpointStore checkpoints = new();
    private readonly TestIntegritySigner integritySigner = new();
    private readonly TestAuditSigner auditSigner = new();
    private readonly IntegrityOptions integrityOptions = new() { InstallationId = Guid.NewGuid() };
    public RecordingTransport Transport { get; } = new();
    protected override void ConfigureWebHost(IWebHostBuilder builder)
    {
        var root = new DirectoryInfo(AppContext.BaseDirectory);
        while (root is not null && !File.Exists(Path.Combine(root.FullName, "Valvra.slnx"))) root = root.Parent;
        if (root is null) throw new DirectoryNotFoundException("Valvra source root missing.");
        builder.UseContentRoot(Path.Combine(root.FullName, "src", "Valvra.Web"));
        connection.Open(); builder.UseEnvironment("Testing");
        builder.ConfigureServices(services =>
        {
            // Keep each synthetic host's antiforgery keys out of the user's key ring.
            services.AddDataProtection().UseEphemeralDataProtectionProvider();
            services.RemoveAll<VaultDbContext>(); services.RemoveAll<DbContextOptions<VaultDbContext>>();
            services.RemoveAll<IDbContextOptionsConfiguration<VaultDbContext>>();
            services.AddDbContext<VaultDbContext>(options => options.UseSqlite(connection.ConnectionString));
            services.RemoveAll<IDirectoryProvider>(); services.AddSingleton<IDirectoryProvider>(new FakeDirectory {ReportGlobalRoles=false});
            services.RemoveAll<Valvra.Web.Administration.IApplicationSettingsStore>();
            services.AddSingleton<Valvra.Web.Administration.IApplicationSettingsStore, MemoryApplicationSettings>();
            services.RemoveAll<Valvra.Web.Administration.IDirectoryConfigurationProbe>();
            services.AddSingleton<Valvra.Web.Administration.IDirectoryConfigurationProbe, FakeDirectoryProbe>();
            services.RemoveAll<ISecretCipher>(); services.AddSingleton<ISecretCipher>(cipher);
            services.RemoveAll<IntegrityOptions>(); services.AddSingleton(integrityOptions);
            services.RemoveAll<IIntegrityCheckpointStore>(); services.AddSingleton<IIntegrityCheckpointStore>(checkpoints);
            services.RemoveAll<IIntegritySigner>(); services.AddSingleton<IIntegritySigner>(integritySigner);
            services.RemoveAll<IAuditSigner>(); services.AddSingleton<IAuditSigner>(auditSigner);
            services.RemoveAll<IAuditTransport>(); services.AddSingleton<IAuditTransport>(Transport);
            services.RemoveAll<IAuditReader>(); services.AddSingleton<IAuditReader>(new TestAuditReader(Transport));
            services.AddSingleton(new TestIdentityOptions(preview ? "user" : null));
            if (preview)
            {
                services.AddSingleton<IStartupFilter, LoopbackPreviewScheme>();
                // Browser suites share one synthetic identity and exceed a normal
                // user's request budget. Only this loopback test adapter disables
                // throttling; ordinary security tests retain production limits.
                services.PostConfigure<Microsoft.AspNetCore.RateLimiting.RateLimiterOptions>(options => options.GlobalLimiter = null);
                services.PostConfigure<Microsoft.AspNetCore.Antiforgery.AntiforgeryOptions>(options =>
                {
                    options.Cookie.Name = "Valvra-Browser-Test-CSRF";
                    options.Cookie.SecurePolicy = Microsoft.AspNetCore.Http.CookieSecurePolicy.None;
                });
            }
            var store = new SetupConfigurationStore(setupDirectory); store.Initialize();
            services.RemoveAll<SetupConfigurationStore>(); services.AddSingleton(store);
            services.AddAuthentication("Test").AddScheme<AuthenticationSchemeOptions, TestAuthentication>("Test", _ => { });
            services.PostConfigure<AuthenticationOptions>(options => { options.DefaultAuthenticateScheme = "Test"; options.DefaultChallengeScheme = "Test"; });
            // TestServer has no Negotiate connection state; use a test-only scheme provider.
            services.RemoveAll<IAuthenticationSchemeProvider>();
            services.AddSingleton<IAuthenticationSchemeProvider>(_ =>
            {
                var authentication = new AuthenticationOptions { DefaultAuthenticateScheme = "Test", DefaultChallengeScheme = "Test" };
                authentication.AddScheme("Test", scheme => scheme.HandlerType = typeof(TestAuthentication));
                return new AuthenticationSchemeProvider(Options.Create(authentication));
            });
        });
    }
    public HttpClient Client(string? id)
    {
        var client = CreateClient(new WebApplicationFactoryClientOptions { BaseAddress = new Uri("https://localhost"), AllowAutoRedirect = false });
        using var scope = Services.CreateScope(); scope.ServiceProvider.GetRequiredService<VaultDbContext>().Database.EnsureCreated();
        if (checkpoints.Value is null)
        {
            var integrity = scope.ServiceProvider.GetRequiredService<VaultIntegrity>(); integrity.InitializeEmptyAsync(default).GetAwaiter().GetResult();
            integrity.RunAsync(async () => {
                var db = scope.ServiceProvider.GetRequiredService<VaultDbContext>();
                db.Grants.Add(new AccessGrant { TargetKind = TargetKind.System, TargetId = integrity.InstallationId, SubjectKind = SubjectKind.User,
                    Provider = "ad", SubjectId = "user", Permissions = (VaultPermission)(int)(GlobalRole.AccessAdministrator | GlobalRole.SystemAdministrator | GlobalRole.Auditor), Revision = 1 });
                await integrity.SaveAsync(default);
            }, default).GetAwaiter().GetResult();
        }
        if (id is not null) client.DefaultRequestHeaders.Add("X-Test-Identity", id);
        return client;
    }
    public async Task AddCsrfAsync(HttpClient client)
    {
        var session = await client.GetFromJsonAsync<JsonElement>("/api/session");
        client.DefaultRequestHeaders.Add("X-CSRF-TOKEN", session.GetProperty("csrfToken").GetString());
    }
    public override async ValueTask DisposeAsync() { await base.DisposeAsync(); await connection.DisposeAsync(); cipher.Dispose(); integritySigner.Dispose(); auditSigner.Dispose(); if (Directory.Exists(setupDirectory)) Directory.Delete(setupDirectory, true); }
}

internal sealed record TestIdentityOptions(string? DefaultSubject);
// Browser test adapter, excluded from production. No real identities or credentials are used.
internal sealed class LoopbackPreviewScheme : IStartupFilter
{
    public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next) => app =>
    {
        app.Use(async (context, continuation) =>
        {
            if (context.Connection.RemoteIpAddress is not { } address || !IPAddress.IsLoopback(address))
            { context.Response.StatusCode = 403; return; }
            context.Request.Scheme = "https";
            await continuation(context);
        });
        next(app);
    };
}
internal sealed class TestAuthentication(IOptionsMonitor<AuthenticationSchemeOptions> options, ILoggerFactory logger, UrlEncoder encoder, TestIdentityOptions identityOptions)
    : AuthenticationHandler<AuthenticationSchemeOptions>(options, logger, encoder)
{
    protected override Task<AuthenticateResult> HandleAuthenticateAsync()
    {
        var id = Request.Headers["X-Test-Identity"].FirstOrDefault() ?? identityOptions.DefaultSubject;
        if (id is null) return Task.FromResult(AuthenticateResult.NoResult());
        var identity = new ClaimsIdentity([new Claim(ClaimTypes.PrimarySid, id), new Claim(ClaimTypes.Name, id)], "Test");
        return Task.FromResult(AuthenticateResult.Success(new AuthenticationTicket(new ClaimsPrincipal(identity), "Test")));
    }
}

internal sealed class TestAuditReader(RecordingTransport transport) : IAuditReader
{
    public Task<IReadOnlyList<AuditEventView>> ReadSnapshotAsync(Actor actor,AuditQuery query,CancellationToken ct){
        if(!actor.IsEnabled||!actor.IsAuditor)throw new AccessDeniedException();
        return Task.FromResult(AuditReader.SelectSnapshot(transport.Events.Select(x=>new AuditEventView(x,AuditSignature.Hash(x),"test-key",true)),query));
    }
    public Task<AuditTargetOptions> ReadTargetsAsync(Actor actor, CancellationToken ct)
    {
        if (!actor.IsEnabled || !actor.IsAuditor) throw new AccessDeniedException();
        return Task.FromResult(AuditReader.BuildTargets(transport.Events.Select(x=>new AuditEventView(x,AuditSignature.Hash(x),"test-key",true))));
    }
    public Task<IReadOnlyList<AuditEventView>> ReadAsync(Actor actor, AuditQuery query, CancellationToken ct)
    {
        if (!actor.IsEnabled || !actor.IsAuditor) throw new AccessDeniedException();
        if (query.Offset < 0 || query.Offset > 1000000) throw new VaultValidationException("Ogiltig sidposition.");
        return Task.FromResult<IReadOnlyList<AuditEventView>>(transport.Events.OrderByDescending(x => x.Timestamp)
            .Where(x => (query.From is null || x.Timestamp >= query.From) && (query.To is null || x.Timestamp < query.To)
                && (query.Action is null || x.Action == query.Action) && (query.ActorId is null || x.ActorId == query.ActorId)
                && (query.ActorProvider is null || x.ActorProvider == query.ActorProvider)
                && (query.TargetId is null || x.TargetId == query.TargetId) && query.MatchesScope(x))
            .Skip(query.Offset).Take(200).Select(x => new AuditEventView(x, AuditSignature.Hash(x), "test-key", true)).ToArray());
    }
}
