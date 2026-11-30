using System.Diagnostics;
using System.Runtime.Versioning;
using System.Security.Principal;
using Microsoft.Data.SqlClient;
using Npgsql;

namespace Valvra.Web.Setup;

[SupportedOSPlatform("windows")]
internal static class ServerSetup
{
    internal static async Task<int> RunAsync(string[] args)
    {
        var pause = args.Length == 0 && !Console.IsInputRedirected;
        try
        {
            if (args is ["--help"] or ["-h"] or ["/?"])
            {
                Console.WriteLine("Valvra Setup | Windows x64 / IIS\nValvra.Setup.exe [install | plan | upgrade]\nplan visar installerad byggversion, målpaket och väntande migreringar medan webbplatsen körs.\nupgrade kontrollerar målet igen och ber om bekräftelse före driftstoppet.\nStarta från det uppackade paketet med ett förhöjt Windows-konto med databasrättigheter. Utan argument visas menyn.");
                return 0;
            }
            if (args is ["--database", "install", var service, var draftFile])
            {
                await InstallDatabasesAsync(service, draftFile);
                return 0;
            }
            if (args is ["--seed-draft", var directory, var draft, var host, var encryption, var audit, var integrity])
            {
                var values = System.Text.Json.JsonSerializer.Deserialize<SetupDraft>(await File.ReadAllTextAsync(draft)) ?? throw new InvalidDataException();
                values.Fields["hosts"] = host;
                values.Fields["encryptionThumbprint"] = encryption;
                values.Fields["auditThumbprint"] = audit;
                values.Fields["integrityThumbprint"] = integrity;
                new SetupConfigurationStore(directory).SaveDraft(values);
                return 0;
            }
            if (args is ["--database", var action, var config, var poolAccount, var digest, var tls]
                && action is "describe" or "inspect" or "upgrade" && tls is "verify" or "trust-sql")
            {
                var store = new SetupConfigurationStore(config);
                var settings = store.ReadForMaintenance(digest);
                if (!store.HasCheckpoint) throw new InvalidOperationException("Valvets integritetskontrollpunkt saknas. Kontrollera installationsmappen.");
                var target = OperatorDatabase.FromRuntime(settings.VaultDatabase.Provider, settings.VaultDatabase.ConnectionString, poolAccount, tls == "trust-sql");
                if (action == "describe")
                {
                    Console.WriteLine(System.Text.Json.JsonSerializer.Serialize(new {target.DisplayName, target.Runtime, target.RuntimeTrustsSqlCertificate}));
                    return 0;
                }
                await target.UpgradeAsync(apply: action == "upgrade");
                return 0;
            }
            if (args.Length > 1 || args.Length == 1 && args[0] is not ("install" or "upgrade" or "plan"))
                throw new ArgumentException("Okänt alternativ. Använd Valvra.Setup.exe --help.");
            using var identity = WindowsIdentity.GetCurrent();
            if (!new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator))
            {
                var elevated = new ProcessStartInfo(Environment.ProcessPath!) { UseShellExecute = true, Verb = "runas" };
                foreach (var argument in args) elevated.ArgumentList.Add(argument);
                using var child = Process.Start(elevated) ?? throw new InvalidOperationException("Setup kunde inte startas som administratör.");
                pause = false;
                child.WaitForExit();
                return child.ExitCode;
            }
            Console.WriteLine($"Valvra Setup · Installation och uppgradering\nWindows-konto  {identity.Name}");
            using var mutex = new Mutex(false, @"Global\Valvra.ServerSetup");
            bool acquired;
            try { acquired = mutex.WaitOne(0); }
            catch (AbandonedMutexException) { acquired = true; }
            if (!acquired) throw new InvalidOperationException("En annan Valvra-installation körs redan.");
            try
            {
                var ps = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe")) { UseShellExecute = false };
                foreach (var option in new[] { "-NoProfile", "-File", Path.Combine(AppContext.BaseDirectory, "ServerSetup.ps1") }.Concat(args))
                    ps.ArgumentList.Add(option);
                using var process = Process.Start(ps) ?? throw new InvalidOperationException("Windows PowerShell kunde inte startas.");
                process.WaitForExit();
                return process.ExitCode;
            }
            finally { mutex.ReleaseMutex(); }
        }
        catch (Exception ex)
        {
            // Driver exception messages can include server-generated details. Never log connection strings.
            Console.Error.WriteLine(ex switch
            {
                SqlException sql => $"SQL Server avbröt åtgärden (fel {sql.Number}). Kontrollera anslutning, TLS och kontots rättigheter.",
                PostgresException pg => $"PostgreSQL avbröt åtgärden (SQLSTATE {pg.SqlState}). Kontrollera databas, roll och rättigheter.",
                NpgsqlException => "PostgreSQL-anslutningen misslyckades. Kontrollera servernamn, TLS och SSPI/GSS-mappningen.",
                _ => ex.Message
            });
            return 1;
        }
        finally
        {
            if (pause)
            {
                Console.Write("Tryck på Retur för att stänga. ");
                Console.ReadLine();
            }
        }
    }

    private static async Task InstallDatabasesAsync(string service, string draftFile)
    {
        var provider = Prompt("Databasmotor (1 SQL Server, 2 PostgreSQL)", "1") switch
        {
            "1" => "SqlServer", "2" => "PostgreSql", _ => throw new ArgumentException("Välj 1 eller 2.")
        };
        var host = Prompt("Databasserver");
        var sql = provider == "SqlServer";
        var port = sql ? 0 : int.Parse(Prompt("PostgreSQL-port", "5432"), System.Globalization.CultureInfo.InvariantCulture);
        var runtime = sql ? service : Prompt("Befintlig PostgreSQL-inloggningsroll för IIS-tjänsten");
        var vault = OperatorDatabase.New(provider, host, port, Prompt("Valvdatabas", "Valvra"), runtime);
        var audit = OperatorDatabase.New(provider, host, port, Prompt("Separat auditdatabas", "ValvraAudit"), runtime);
        if (vault.Name.Equals(audit.Name, StringComparison.OrdinalIgnoreCase)) throw new ArgumentException("Välj två olika databaser.");
        Console.WriteLine($"Valv  {vault.DisplayName}\nAudit  {audit.DisplayName}\nDriftkonto  {runtime}\nSetup skapar saknade databaser, installerar scheman och ger driftkontot åtkomst.");
        if (Prompt("Skriv INSTALLERA för att fortsätta") != "INSTALLERA") throw new OperationCanceledException("Installationen avbröts före databassteget.");
        // Check both destinations before changing either.
        await vault.PrepareFreshAsync(audit: false, apply: false);
        await audit.PrepareFreshAsync(audit: true, apply: false);
        await vault.PrepareFreshAsync(audit: false, apply: true);
        await audit.PrepareFreshAsync(audit: true, apply: true);
        var draft = new SetupDraft();
        foreach (var (prefix, database) in new[] { ("vault", vault.Name), ("writer", audit.Name) })
        {
            draft.Fields[prefix + "Provider"] = provider;
            draft.Fields[prefix + "Server"] = host;
            draft.Fields[prefix + "Database"] = database;
            draft.Fields[prefix + "Authentication"] = "Windows";
            if (!sql)
            {
                draft.Fields[prefix + "Port"] = port.ToString(System.Globalization.CultureInfo.InvariantCulture);
                draft.Fields[prefix + "Username"] = runtime;
            }
        }
        draft.Fields["provision"] = "false";
        await File.WriteAllTextAsync(draftFile, System.Text.Json.JsonSerializer.Serialize(draft));
        Console.WriteLine("Valv- och auditdatabasen är förberedda.");
    }

    internal static string Prompt(string label, string? fallback = null)
    {
        Console.Write(fallback is null ? $"{label}: " : $"{label} [{fallback}]: ");
        var answer = Console.ReadLine()?.Trim() ?? throw new OperationCanceledException("Inmatningen avslutades.");
        return answer.Length != 0 ? answer : fallback ?? throw new ArgumentException("Värdet krävs.");
    }
}
