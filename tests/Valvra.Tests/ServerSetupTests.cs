using Microsoft.Data.SqlClient;
using Npgsql;
using System.Security.Cryptography;
using Valvra.Web.Setup;
using Xunit;

namespace Valvra.Tests;

public sealed class ServerSetupTests
{
    [Fact]
    public void SqlUpgradeUsesWindowsIdentityAndKeepsRuntimeLoginOnlyForGrants()
    {
        var target = OperatorDatabase.FromRuntime("SqlServer",
            "Server=listener;Database=Vault;User ID=app;Password=runtime-only;MultiSubnetFailover=true;TrustServerCertificate=true", @"EXAMPLE\pool$");
        using var connection = target.Connect();
        var op = new SqlConnectionStringBuilder(connection.ConnectionString);
        Assert.True(op.IntegratedSecurity);
        Assert.Equal("", op.UserID);
        Assert.Equal("", op.Password);
        Assert.Equal("app", target.Runtime);
        Assert.Equal("Vault", op.InitialCatalog);
        Assert.Equal("tcp:listener", op.DataSource);
        Assert.True(op.MultiSubnetFailover);
        Assert.False(op.TrustServerCertificate);
        Assert.True(target.RuntimeTrustsSqlCertificate);
        Assert.Equal(SqlConnectionEncryptOption.Mandatory, op.Encrypt);
    }

    [Theory]
    [InlineData(true, true, true)]
    [InlineData(true, false, false)]
    [InlineData(false, true, false)]
    public void CertificateExceptionRequiresExplicitOperatorChoiceAndConfiguredRuntimeException(bool configured, bool approved, bool expected)
    {
        var runtime = new SqlConnectionStringBuilder { DataSource = "db", InitialCatalog = "Vault", UserID = "app", TrustServerCertificate = configured };
        var target = OperatorDatabase.FromRuntime("SqlServer", runtime.ConnectionString, "pool", approved);
        using var connection = target.Connect();
        Assert.Equal(expected, new SqlConnectionStringBuilder(connection.ConnectionString).TrustServerCertificate);
    }

    [Theory]
    [InlineData(@"db\SQLEXPRESS", @"tcp:db\SQLEXPRESS")]
    [InlineData(@"tcp:db\SQL2022,1435", @"tcp:db\SQL2022,1435")]
    [InlineData(@".\SQLEXPRESS", @"lpc:localhost\SQLEXPRESS")]
    [InlineData(@"lpc:(LOCAL)\SQL2022", @"lpc:localhost\SQL2022")]
    [InlineData(@"localhost\SQLEXPRESS,1435", @"tcp:localhost\SQLEXPRESS,1435")]
    [InlineData(@"tcp:.\SQLEXPRESS", @"tcp:localhost\SQLEXPRESS")]
    [InlineData("(local),1435", "tcp:localhost,1435")]
    [InlineData("tcp:localhost", "tcp:localhost")]
    [InlineData(".", "lpc:localhost")]
    [InlineData("LOCALHOST", "lpc:localhost")]
    [InlineData("localhost.example.test", "tcp:localhost.example.test")]
    [InlineData("127.0.0.1", "tcp:127.0.0.1")]
    [InlineData("[::1],1433", "tcp:[::1],1433")]
    public void PreviewShowsTheSqlTransportAndEndpointActuallyUsed(string supplied, string expected)
    {
        var target = OperatorDatabase.New("SqlServer", supplied, 0, "Vault", "pool");
        using var connection = target.Connect();
        Assert.Equal(expected, new SqlConnectionStringBuilder(connection.ConnectionString).DataSource);
        Assert.Contains(expected, target.DisplayName);
    }

    [Theory]
    [InlineData("np:server")]
    [InlineData("lpc:server")]
    [InlineData("lpc:localhost,1433")]
    [InlineData(@"\\localhost\pipe\sql\query")]
    [InlineData("user@localhost")]
    [InlineData("tcp:lpc:localhost")]
    [InlineData("local;option")]
    [InlineData("server,other")]
    [InlineData("server,65536")]
    [InlineData("server\nlabel")]
    [InlineData("server\u202Ename")]
    public void AmbiguousOrUnsupportedOperatorEndpointsAreRejectedBeforeConnection(string supplied)
        => Assert.Throws<ArgumentException>(() => OperatorDatabase.New("SqlServer", supplied, 0, "Vault", "pool"));

    [Fact]
    public void ALocalMultiSubnetListenerKeepsItsRequiredTcpTransport()
    {
        var runtime = new SqlConnectionStringBuilder
        {
            DataSource = "localhost", InitialCatalog = "Vault", IntegratedSecurity = true, MultiSubnetFailover = true
        };
        var target = OperatorDatabase.FromRuntime("SqlServer", runtime.ConnectionString, "pool");
        using var connection = target.Connect();
        Assert.Equal("tcp:localhost", new SqlConnectionStringBuilder(connection.ConnectionString).DataSource);
        runtime.DataSource = "lpc:localhost";
        Assert.Throws<ArgumentException>(() => OperatorDatabase.FromRuntime("SqlServer", runtime.ConnectionString, "pool"));
    }

    [Fact]
    public void MaintenanceUsesOnlyTheReviewedConfigurationSnapshot()
    {
        if (!OperatingSystem.IsWindows()) return;
        var directory = Directory.CreateTempSubdirectory("valvra-reviewed-");
        try
        {
            var store = new SetupConfigurationStore(directory.FullName);
            store.Save(new() { AllowedHosts = "first.example.test" });
            var file = Path.Combine(directory.FullName, "installation.bin");
            var digest = Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(file)));
            Assert.Equal("first.example.test", store.ReadForMaintenance(digest).AllowedHosts);
            store.Save(new() { AllowedHosts = "second.example.test" });
            Assert.Throws<InvalidOperationException>(() => store.ReadForMaintenance(digest));
        }
        finally { directory.Delete(recursive: true); }
    }

    [Fact]
    public void SetupWritesLeaveExistingStagingFilesUntouched()
    {
        if (!OperatingSystem.IsWindows()) return;
        var directory = Directory.CreateTempSubdirectory("valvra-staging-");
        try
        {
            var existing = new[] { "installation.bin.new", "setup-draft.bin.new" }.Select(name => Path.Combine(directory.FullName,name)).ToArray();
            foreach (var file in existing) File.WriteAllText(file,"previous");
            var store = new SetupConfigurationStore(directory.FullName);
            var first = store.Initialize();
            var second = store.Initialize();
            Assert.False(store.ValidateToken(first));
            Assert.True(store.ValidateToken(second));
            store.SaveDraft(new() { Step = 2 });
            Assert.Equal(2,store.ReadDraft()!.Step);
            store.Save(new());
            Assert.All(existing,file => Assert.Equal("previous",File.ReadAllText(file)));
        }
        finally { directory.Delete(recursive: true); }
    }

    [Fact]
    public void PostgreSqlUpgradeRequiresOperatorSsoAndVerifiedTls()
    {
        var target = OperatorDatabase.FromRuntime("PostgreSql",
            "Host=postgres;Port=5435;Database=Vault;Username=runtime;Password=runtime-only;Passfile=runtime.pgpass", "pool");
        using var connection = target.Connect();
        var op = new NpgsqlConnectionStringBuilder(connection.ConnectionString);
        Assert.Null(op.Password);
        Assert.Null(op.Passfile);
        Assert.Equal("runtime", target.Runtime);
        Assert.Equal("GSS,SSPI", op.RequireAuth);
        Assert.Equal(SslMode.VerifyFull, op.SslMode);
        Assert.Equal("public", op.SearchPath);
        Assert.Equal(5435, op.Port);
    }

    [Theory]
    [InlineData("SqlServer", "master")]
    [InlineData("PostgreSql", "template1")]
    public void SystemCatalogsCannotBeProvisioned(string provider, string database)
        => Assert.Throws<ArgumentException>(() => OperatorDatabase.New(provider, "localhost", 5432, database, "valvra_app"));
}
