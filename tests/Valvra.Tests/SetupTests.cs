using System.Runtime.Versioning;
using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Valvra.Infrastructure.Auditing;
using Valvra.Infrastructure.Configuration;
using Valvra.Infrastructure.Security;
using Valvra.Core;
using Valvra.Web.Setup;
using Xunit;

namespace Valvra.Tests;

public sealed class SetupTests
{
    [Fact]
    public void ConfigurationStreamClearsItsPlaintextOnDisposal()
    {
        var buffer = "temporary test data"u8.ToArray();
        using (var stream = new SettingsStream(buffer))
        {
            Assert.False(stream.CanWrite);
            Assert.Equal((int)'t', stream.ReadByte());
        }
        Assert.All(buffer, value => Assert.Equal(0, value));
    }

    [RequiresWindows]
    public async Task SetupDistinguishesNewInterruptedAndInstalledVaultsAndRejectsMismatchedFiles()
    {
        var directory = Directory.CreateTempSubdirectory("valvra-state-");
        try
        {
            var store = new SetupConfigurationStore(directory.FullName);
            store.Initialize();
            var first = await store.GetSetupStateAsync(default);
            Assert.Null(first.CheckpointDirectory);
            Assert.Null(first.SettingsRevision);

            var checkpoints = new FileIntegrityCheckpointStore(store.IntegrityDirectory);
            using var signer = new TestIntegritySigner();
            await using var lease = await checkpoints.AcquireAsync(default);
            await checkpoints.WriteAsync(new(signer.Sign(first.InstallationId, 0, new string('a', 64))), default);
            var interrupted = await store.GetSetupStateAsync(default);
            Assert.Equal(first.InstallationId, interrupted.InstallationId);
            Assert.Equal(store.IntegrityDirectory, interrupted.CheckpointDirectory);
            Assert.Null(interrupted.SettingsRevision);

            store.Save(new() { Integrity = new() { InstallationId = first.InstallationId } });
            store.Initialize();
            var installed = await store.GetSetupStateAsync(default);
            Assert.Equal(interrupted with { SettingsRevision = 1 }, installed);
            await checkpoints.WriteAsync(new(signer.Sign(Guid.NewGuid(), 0, new string('a', 64))), default);
            await Assert.ThrowsAsync<VaultUnavailableException>(() => store.GetSetupStateAsync(default));
            File.Delete(Path.Combine(directory.FullName, "installation.bin"));
            await Assert.ThrowsAsync<VaultUnavailableException>(() => store.GetSetupStateAsync(default));
        }
        finally { directory.Delete(recursive: true); }
    }

    [RequiresWindows]
    public async Task PublicationRequiresTheCurrentCodeCheckpointAndRevisionAcrossStoreInstances()
    {
        var directory = Directory.CreateTempSubdirectory("valvra-publication-");
        try
        {
            var store = new SetupConfigurationStore(directory.FullName);
            var issuer = new SetupConfigurationStore(directory.FullName);
            var code = issuer.Initialize();
            var state = await store.GetSetupStateAsync(default);
            var settings = new InstallationSettings { Integrity = new() { InstallationId = state.InstallationId } };
            await Assert.ThrowsAsync<VaultConflictException>(() => store.CompleteSetupAsync(settings, state, code, default));
            Assert.True(issuer.ValidateToken(code));

            var checkpoints = new FileIntegrityCheckpointStore(store.IntegrityDirectory);
            using var signer = new TestIntegritySigner();
            await using (var lease = await checkpoints.AcquireAsync(default))
                await checkpoints.WriteAsync(new(signer.Sign(state.InstallationId, 0, new string('a', 64))), default);
            var replacement = issuer.Initialize();
            await Assert.ThrowsAsync<AccessDeniedException>(() => store.CompleteSetupAsync(settings, state, code, default));
            Assert.True(issuer.ValidateToken(replacement));
            Assert.False(store.HasSettings);
            await store.CompleteSetupAsync(settings, state, replacement, default);
            Assert.False(issuer.CanConfigure);
            await Assert.ThrowsAsync<AccessDeniedException>(() => store.CompleteSetupAsync(settings, state, replacement, default));

            var fresh = issuer.Initialize();
            await Assert.ThrowsAsync<VaultConflictException>(() => store.CompleteSetupAsync(settings, state, fresh, default));
            Assert.True(issuer.ValidateToken(fresh));
            Assert.Equal(1, store.ReadSettings()!.SettingsRevision);
            using (File.Open(Path.Combine(directory.FullName, "setup.lock"), FileMode.Open, FileAccess.Read, FileShare.None))
                Assert.ThrowsAny<IOException>(() => issuer.Initialize());
            Assert.True(issuer.ValidateToken(fresh));
        }
        finally { directory.Delete(recursive: true); }
    }

    [RequiresWindows]
    public void CleanupFailureCannotPublishSettingsWithALiveSetupCode()
    {
        var directory = Directory.CreateTempSubdirectory("valvra-code-");
        try
        {
            var store = new SetupConfigurationStore(directory.FullName);
            var code = store.Initialize();
            using (File.Open(Path.Combine(directory.FullName, "setup-token.sha256"), FileMode.Open, FileAccess.Read, FileShare.Read))
                Assert.ThrowsAny<IOException>(() => store.Save(new()));
            Assert.False(store.HasSettings);
            Assert.True(store.ValidateToken(code));
            Assert.Empty(directory.GetFiles("*.new"));
            store.Save(new());
            Assert.False(store.ValidateToken(code));
        }
        finally { directory.Delete(recursive: true); }
    }

    [Fact]
    public void DraftsKeepIncompleteSettingsButExcludeAllPasswordsAndCodes()
    {
        var draft = new SetupDraft { Step = 99, Fields = new()
        {
            ["vaultServer"] = "unfinished,", ["hosts"] = "", ["code"] = "private-code",
            ["vaultPassword"] = "vault-secret", ["writerPassword"] = "writer-secret",
            ["readerPassword"] = "reader-secret", ["readerWindowsPassword"] = "windows-secret",
            ["vaultAdminPassword"] = "admin-secret", ["auditAdminPassword"] = "audit-admin-secret",
            ["unknown"] = "ignored", ["vaultAdminUsername"] = "installer"
        }};
        var sanitized = draft.Sanitized();
        Assert.Equal(4, sanitized.Step);
        Assert.Equal(3, sanitized.Fields.Count);
        Assert.Equal("unfinished,", sanitized.Fields["vaultServer"]);
        Assert.Equal("", sanitized.Fields["hosts"]);
        Assert.Equal("installer", sanitized.Fields["vaultAdminUsername"]);
    }

    [Fact]
    public void ProtectedDraftSurvivesReloadWithoutCompletingInstallation()
    {
        if (!OperatingSystem.IsWindows()) return;
        var directory = Path.Combine(Path.GetTempPath(), "valvra-draft-test-" + Guid.NewGuid());
        try
        {
            var store = new SetupConfigurationStore(directory); var code = store.Initialize();
            Assert.Null(store.ReadDraft());
            store.SaveDraft(new() { Step = 2, Fields = new() { ["adServer"] = "draft.example.test", ["vaultPassword"] = "excluded-secret" } });
            var reloaded = new SetupConfigurationStore(directory);
            Assert.True(reloaded.ValidateToken(code)); Assert.False(reloaded.HasSettings); Assert.False(reloaded.HasCheckpoint);
            var draft = reloaded.ReadDraft()!;
            Assert.Equal(2, draft.Step); Assert.Equal("draft.example.test", Assert.Single(draft.Fields).Value);
            Assert.DoesNotContain("draft.example.test", System.Text.Encoding.UTF8.GetString(File.ReadAllBytes(Path.Combine(directory, "setup-draft.bin"))));
            store.SaveDraft(new() { Step = 3, Fields = new() { ["hosts"] = "new.example.test" } });
            Assert.Equal(3, reloaded.ReadDraft()!.Step);
            store.Save(new());
            Assert.Null(reloaded.ReadDraft()); Assert.False(File.Exists(Path.Combine(directory, "setup-draft.bin")));
            Assert.Throws<AccessDeniedException>(() => reloaded.SaveDraft(new()));
        }
        finally { if (Directory.Exists(directory)) Directory.Delete(directory, true); }
    }

    private static SetupRequest SharedRequest() => new()
    {
        AllowedHosts = "valvra.example.test",
        Vault = new() { Server = "sql.example.test", Database = "Valvra" },
        AuditWriter = new() { Server = "sql.example.test", Database = "ValvraAudit" },
        KeyProtection = new() { ActiveThumbprint = "encryption" }, AuditSigningThumbprint = "audit",
        IntegritySigningThumbprint = "integrity",
        ActiveDirectory = new() { Server = "ad.example.test", BaseDn = "DC=example,DC=test" }
    };

    [Fact]
    public void SharedServiceIdentityIsTheDefaultAndDoesNotStoreReaderCredentials()
    {
        var request = SharedRequest();
        request.AuditReaderWindowsCredentials = new() { Username = "unused", Password = "must-not-be-stored" };
        var settings = SetupValidator.Build(request);
        Assert.Equal(settings.AuditDatabase.WriterConnectionString, settings.AuditDatabase.ReaderConnectionString);
        Assert.Null(settings.AuditDatabase.ReaderWindowsCredentials);
        Assert.DoesNotContain("must-not-be-stored", JsonSerializer.Serialize(settings));
        var connection = new Microsoft.Data.SqlClient.SqlConnectionStringBuilder(settings.AuditDatabase.ReaderConnectionString);
        Assert.True(connection.IntegratedSecurity); Assert.Equal("", connection.Password);
        using var stream = new MemoryStream(JsonSerializer.SerializeToUtf8Bytes(settings));
        ValvraRegistration.ValidateProduction(new ConfigurationBuilder().AddJsonStream(stream).Build());
    }

    [Theory]
    [InlineData("Valvra", "Valvra")]
    [InlineData("Valvra", "OtherAudit")]
    public void SharedIdentityDoesNotRemoveDatabaseSeparation(string writerDatabase, string readerDatabase)
    {
        var request = SharedRequest(); request.UseSeparateAuditReader = true;
        request.AuditWriter.Database = writerDatabase;
        request.AuditReader = new() { Server = "sql.example.test", Database = readerDatabase };
        using var stream = new MemoryStream(JsonSerializer.SerializeToUtf8Bytes(SetupValidator.Build(request)));
        Assert.Throws<InvalidOperationException>(() => ValvraRegistration.ValidateProduction(new ConfigurationBuilder().AddJsonStream(stream).Build()));
    }

    [Fact]
    public void SeparateReaderDropsUnusedWindowsCredentials()
    {
        var request = SharedRequest();
        request.UseSeparateAuditReader = true;
        request.AuditReader = new() { Server = request.AuditWriter.Server, Database = request.AuditWriter.Database,
            Authentication = "Password", Username = "reader", Password = "synthetic" };
        request.AuditReaderWindowsCredentials = new() { Username = "unused", Password = "never-store-this" };
        var settings = SetupValidator.Build(request);
        Assert.Null(settings.AuditDatabase.ReaderWindowsCredentials);
        Assert.DoesNotContain("never-store-this", JsonSerializer.Serialize(settings));
        request.AuditReader.Authentication = "Windows";
        Assert.Equal("unused", SetupValidator.Build(request).AuditDatabase.ReaderWindowsCredentials!.Username);
        request.AuditReaderWindowsCredentials.Username = "";
        Assert.Null(SetupValidator.Build(request).AuditDatabase.ReaderWindowsCredentials);
    }

    [Theory]
    [InlineData("SqlServer")]
    [InlineData("PostgreSql")]
    public void ProvisioningRequiresTheSelectedDatabaseAndTransportAndDoesNotPool(string provider)
    {
        var runtime = new DatabaseSetupInput { Provider = provider, Server = "db.example.test", Database = "Vault" };
        var admin = new DatabaseSetupInput { Provider = provider, Server = runtime.Server, Database = runtime.Database,
            Authentication = "Password", Username = "installer", Password = "temporary" };
        var connection = SetupValidator.ProvisioningConnection(runtime, admin);
        Assert.False(provider == "SqlServer"
            ? new Microsoft.Data.SqlClient.SqlConnectionStringBuilder(connection).Pooling
            : new Npgsql.NpgsqlConnectionStringBuilder(connection).Pooling);
        admin.Database = "Other";
        Assert.Throws<VaultValidationException>(() => SetupValidator.ProvisioningConnection(runtime, admin));
        admin.Database = runtime.Database;
        if (provider == "PostgreSql") admin.Port++;
        else admin.TrustServerCertificate = true;
        Assert.Throws<VaultValidationException>(() => SetupValidator.ProvisioningConnection(runtime, admin));
        admin.Password = "";
        Assert.Throws<VaultValidationException>(() => SetupValidator.Connection(admin));
    }

    [Fact]
    public void SeparateReaderRemainsAnExplicitOption()
    {
        var request = SharedRequest(); request.UseSeparateAuditReader = true;
        request.AuditReader = new() { Server = "sql.example.test", Database = "ValvraAudit", Authentication = "Password", Username = "reader", Password = "synthetic" };
        var settings = SetupValidator.Build(request);
        Assert.NotEqual(settings.AuditDatabase.WriterConnectionString, settings.AuditDatabase.ReaderConnectionString);
        Assert.Equal("reader", new Microsoft.Data.SqlClient.SqlConnectionStringBuilder(settings.AuditDatabase.ReaderConnectionString).UserID);
        request.AuditReader.Provider = "PostgreSql";
        Assert.Throws<VaultValidationException>(() => SetupValidator.Build(request));
    }

    [Theory]
    [InlineData(true, true, true)]
    [InlineData(true, true, false)]
    [InlineData(true, false, true)]
    [InlineData(false, true, false)]
    public void SharedAndSeparateMinimalAuditPermissionsAreAccepted(bool insert, bool select, bool writer) =>
        SetupValidator.ValidateAuditPermissions([insert, select, false, false, false, false], writer);

    [Theory]
    [InlineData(0, true)]
    [InlineData(1, false)]
    [InlineData(2, true)]
    [InlineData(3, true)]
    [InlineData(4, true)]
    [InlineData(5, true)]
    [InlineData(2, false)]
    [InlineData(3, false)]
    [InlineData(4, false)]
    [InlineData(5, false)]
    public void MissingRequiredOrDestructiveAuditPermissionsAreRejected(int index, bool writer)
    {
        bool?[] permissions = [true, true, false, false, false, false];
        permissions[index] = index >= 2;
        Assert.Throws<InvalidOperationException>(() => SetupValidator.ValidateAuditPermissions(permissions, writer));
    }

    [Theory]
    [InlineData(0)] [InlineData(1)] [InlineData(2)] [InlineData(3)] [InlineData(4)] [InlineData(5)]
    public void UnknownAuditPermissionsFailClosed(int index)
    {
        bool?[] permissions = [true, true, false, false, false, false]; permissions[index] = null;
        Assert.Throws<InvalidOperationException>(() => SetupValidator.ValidateAuditPermissions(permissions, true));
        Assert.Throws<InvalidOperationException>(() => SetupValidator.ValidateAuditPermissions(permissions, false));
    }

    [Fact]
    public void BootstrapCodeIsHighEntropyAndOnlyItsHashIsStored()
    {
        var directory = Path.Combine(Path.GetTempPath(), "valvra-bootstrap-test-" + Guid.NewGuid());
        try
        {
            var store = new SetupConfigurationStore(directory); var code = store.Initialize();
            Assert.Equal(64, code.Length); Assert.True(store.ValidateToken(code));
            Assert.False(store.ValidateToken(new string('0', 64))); Assert.False(store.ValidateToken(null));
            Assert.DoesNotContain(code, File.ReadAllText(Path.Combine(directory, "setup-token.sha256")));
            var replacement = store.Initialize(); Assert.False(store.ValidateToken(code)); Assert.True(store.ValidateToken(replacement));
        }
        finally { if (Directory.Exists(directory)) Directory.Delete(directory, true); }
    }

    [Fact]
    public void WindowsSqlConnectionDoesNotStoreDatabasePassword()
    {
        var connection = new Microsoft.Data.SqlClient.SqlConnectionStringBuilder(SetupValidator.Connection(new DatabaseSetupInput
        { Server = "database.example.test", Database = "Valvra", Authentication = "Windows", Username = "unused", Password = "must-not-be-stored" }));
        Assert.True(connection.IntegratedSecurity); Assert.False(connection.TrustServerCertificate);
        Assert.Equal("", connection.Password); Assert.Equal("", connection.UserID);
    }

    [Fact]
    public void DatabaseFieldsCannotInjectConnectionStringOptions()
    {
        var connection = new Microsoft.Data.SqlClient.SqlConnectionStringBuilder(SetupValidator.Connection(new DatabaseSetupInput
        { Server = "server;TrustServerCertificate=true", Database = "Valvra", Authentication = "Windows" }));
        Assert.False(connection.TrustServerCertificate); Assert.Equal("server;TrustServerCertificate=true", connection.DataSource);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void SqlConnectionOptionsSurviveSetupAndProductionValidation(bool separateReader)
    {
        var request = SharedRequest();
        request.Vault.TrustServerCertificate = true;
        request.Vault.MultiSubnetFailover = true;
        request.Vault.ConnectTimeoutSeconds = 45;
        request.AuditWriter.TrustServerCertificate = true;
        request.UseSeparateAuditReader = separateReader;
        request.AuditReader = new() { Server = "sql.example.test", Database = "ValvraAudit" };
        var settings = SetupValidator.Build(request);
        var vault = new Microsoft.Data.SqlClient.SqlConnectionStringBuilder(settings.VaultDatabase.ConnectionString);
        Assert.True(vault.TrustServerCertificate); Assert.True(vault.MultiSubnetFailover);
        Assert.Equal(45, vault.ConnectTimeout);
        Assert.Equal(Microsoft.Data.SqlClient.SqlConnectionEncryptOption.Mandatory, vault.Encrypt);
        Assert.True(new Microsoft.Data.SqlClient.SqlConnectionStringBuilder(settings.AuditDatabase.WriterConnectionString).TrustServerCertificate);
        Assert.Equal(!separateReader, new Microsoft.Data.SqlClient.SqlConnectionStringBuilder(settings.AuditDatabase.ReaderConnectionString).TrustServerCertificate);
        using var stream = new MemoryStream(JsonSerializer.SerializeToUtf8Bytes(settings));
        ValvraRegistration.ValidateProduction(new ConfigurationBuilder().AddJsonStream(stream).Build());
        vault.Encrypt = Microsoft.Data.SqlClient.SqlConnectionEncryptOption.Optional;
        settings.VaultDatabase.ConnectionString = vault.ConnectionString;
        using var invalid = new MemoryStream(JsonSerializer.SerializeToUtf8Bytes(settings));
        Assert.Throws<InvalidOperationException>(() => ValvraRegistration.ValidateProduction(new ConfigurationBuilder().AddJsonStream(invalid).Build()));
    }

    [Theory]
    [InlineData("SqlServer", 0)]
    [InlineData("SqlServer", 121)]
    [InlineData("PostgreSql", 0)]
    [InlineData("PostgreSql", 121)]
    public void ConnectionTimeoutMustBeBounded(string provider, int timeout) =>
        Assert.Throws<VaultValidationException>(() => SetupValidator.Connection(new()
        { Provider = provider, Server = "db.example.test", Database = "Valvra", ConnectTimeoutSeconds = timeout }));

    [Fact]
    public void PostgresKeepsCertificateValidationAndRejectsSqlOnlyOptions()
    {
        var input = new DatabaseSetupInput { Provider = "PostgreSql", Server = "db.example.test", Database = "Valvra", ConnectTimeoutSeconds = 30 };
        var connection = new Npgsql.NpgsqlConnectionStringBuilder(SetupValidator.Connection(input));
        Assert.Equal(Npgsql.SslMode.VerifyFull, connection.SslMode); Assert.Equal(30, connection.Timeout);
        Assert.Equal(Npgsql.GssEncryptionMode.Disable, connection.GssEncryptionMode);
        Assert.Equal("GSS,SSPI", connection.RequireAuth);
        Assert.Equal("public", connection.SearchPath);
        input.Authentication = "Password"; input.Username = "vault"; input.Password = "synthetic";
        var password = new Npgsql.NpgsqlConnectionStringBuilder(SetupValidator.Connection(input));
        Assert.Equal("Password,MD5,ScramSHA256", password.RequireAuth);
        input.TrustServerCertificate = true;
        Assert.Throws<VaultValidationException>(() => SetupValidator.Connection(input));
        input.TrustServerCertificate = false; input.MultiSubnetFailover = true;
        Assert.Throws<VaultValidationException>(() => SetupValidator.Connection(input));
    }

    [Fact]
    public void PostgresRequiresNetworkHostsAndCannotFallBackToUnauthenticatedAccess()
    {
        var input = new DatabaseSetupInput { Provider = "PostgreSql", Server = "primary.example.test,standby.example.test", Database = "Vault" };
        var connection = new Npgsql.NpgsqlConnectionStringBuilder(SetupValidator.Connection(input));
        Assert.Equal(input.Server, connection.Host);
        foreach (var host in new[] { "/tmp", "db.example.test,/tmp", "db.example.test,", "@socket" })
        {
            input.Server = host;
            Assert.Throws<VaultValidationException>(() => SetupValidator.Connection(input));
        }
        foreach (var auth in new[] { "None", "SSPI,None", "Password" })
        {
            connection.RequireAuth = auth;
            Assert.Throws<InvalidOperationException>(() => ValvraRegistration.PostgreSqlConnection(connection));
        }
        connection.RequireAuth = "GSS";
        connection.SslMode = Npgsql.SslMode.Require;
        Assert.Throws<InvalidOperationException>(() => ValvraRegistration.PostgreSqlConnection(connection));
    }

    [Fact]
    public void ExistingPostgresConnectionsUseTheSameTlsAndAuthenticationPolicyAsSetup()
    {
        const string connection = "Host=db.example.test;SSL Mode=VerifyFull;Username=service;Database=";
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["VaultDatabase:Provider"] = "PostgreSql", ["VaultDatabase:ConnectionString"] = connection + "Vault",
            ["AuditDatabase:Provider"] = "PostgreSql", ["AuditDatabase:WriterConnectionString"] = connection + "Audit;Password=synthetic",
            ["AuditDatabase:ReaderConnectionString"] = connection + "Audit;Password=synthetic;Require Auth=ScramSHA256"
        }).Build();
        using var services = new ServiceCollection().AddValvra(config).BuildServiceProvider();
        var vault = services.GetRequiredService<VaultDatabaseOptions>();
        var audit = services.GetRequiredService<AuditDatabaseOptions>();
        foreach (var (value, auth) in new[] { (vault.ConnectionString, "GSS,SSPI"),
            (audit.WriterConnectionString, "Password,MD5,ScramSHA256"), (audit.ReaderConnectionString, "ScramSHA256") })
        {
            var builder = new Npgsql.NpgsqlConnectionStringBuilder(value);
            Assert.Equal(Npgsql.SslMode.VerifyFull, builder.SslMode);
            Assert.Equal(Npgsql.GssEncryptionMode.Disable, builder.GssEncryptionMode);
            Assert.Equal("public", builder.SearchPath);
            Assert.Equal(auth, builder.RequireAuth);
        }
    }

    [Fact]
    public async Task ProtectedSettingsDoNotExposePlaintextAndConsumeBootstrap()
    {
        if (!OperatingSystem.IsWindows()) return;
        await ProtectedSettingsWindowsAsync();
    }

    [SupportedOSPlatform("windows")]
    private static Task ProtectedSettingsWindowsAsync()
    {
        var directory = Path.Combine(Path.GetTempPath(), "valvra-settings-test-" + Guid.NewGuid());
        try
        {
            var store = new SetupConfigurationStore(directory); var code = store.Initialize();
            var settings = new InstallationSettings(); settings.AuditDatabase.ReaderConnectionString = "synthetic-configuration-secret";
            store.Save(settings); Assert.False(store.ValidateToken(code)); Assert.True(store.HasSettings);
            var bytes = File.ReadAllBytes(Path.Combine(directory, "installation.bin"));
            Assert.DoesNotContain("synthetic-configuration-secret", System.Text.Encoding.UTF8.GetString(bytes));
            using var stream = store.Load(); using var reader = new StreamReader(stream!);
            Assert.Contains("synthetic-configuration-secret", reader.ReadToEnd());
            var original = store.ReadSettings()!;
            var candidate = Valvra.Web.Administration.DirectorySettings.From(original) with {Server="new.example.test", UserSearchBaseDn="OU=Users,DC=example"};
            var updated = store.UpdateDirectory(candidate); Assert.Equal(candidate.Revision+1,updated.Revision);
            var reloaded = store.ReadSettings()!;
            Assert.Equal(original.AuditDatabase.ReaderConnectionString,reloaded.AuditDatabase.ReaderConnectionString);
            Assert.Equal(original.Integrity.InstallationId,reloaded.Integrity.InstallationId);
            Assert.Equal(JsonSerializer.Serialize(original.KeyProtection),JsonSerializer.Serialize(reloaded.KeyProtection));
            Assert.Equal(JsonSerializer.Serialize(original.LdapTests),JsonSerializer.Serialize(reloaded.LdapTests));
            Assert.Equal(JsonSerializer.Serialize(original.Identity),JsonSerializer.Serialize(reloaded.Identity));
            Assert.Throws<VaultConflictException>(()=>store.UpdateDirectory(candidate));
            Assert.DoesNotContain("new.example.test",System.Text.Encoding.UTF8.GetString(File.ReadAllBytes(Path.Combine(directory,"installation.bin"))));
            bytes = File.ReadAllBytes(Path.Combine(directory,"installation.bin"));
            bytes[bytes.Length / 2] ^= 1; File.WriteAllBytes(Path.Combine(directory, "installation.bin"), bytes);
            Assert.Throws<CryptographicException>(() => store.Load());
            return Task.CompletedTask;
        }
        finally { if (Directory.Exists(directory)) Directory.Delete(directory, true); }
    }
}
