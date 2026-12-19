using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Valvra.Infrastructure.Auditing;
using Valvra.Infrastructure.Configuration;
using Valvra.Infrastructure.Identity;
using Valvra.Infrastructure.Security;
using Valvra.Web.Administration;
using Valvra.Core;

namespace Valvra.Web.Setup;

public sealed class InstallationSettings
{
    public string AllowedHosts { get; set; } = "localhost";
    public VaultDatabaseOptions VaultDatabase { get; set; } = new();
    public AuditDatabaseOptions AuditDatabase { get; set; } = new();
    public KeyProtectionOptions KeyProtection { get; set; } = new();
    public ActiveDirectoryOptions ActiveDirectory { get; set; } = new();
    public IdentitySelection Identity { get; set; } = new();
    public long SettingsRevision { get; set; }
    public LdapTestOptions LdapTests { get; set; } = new();
    public IntegrityOptions Integrity { get; set; } = new();
}

// Configuration can include database passwords. Clear the serialized copy when
// the configuration reader has consumed it, including exceptional exits.
internal sealed class SettingsStream : MemoryStream
{
    private readonly byte[] plaintext;
    internal SettingsStream(byte[] plaintext) : base(plaintext, writable: false) => this.plaintext = plaintext;

    protected override void Dispose(bool disposing)
    {
        CryptographicOperations.ZeroMemory(plaintext);
        base.Dispose(disposing);
    }
}

public sealed class SetupConfigurationStore(string directory)
{
    private readonly object writeLock = new();
    private volatile bool installed = File.Exists(Path.Combine(directory, "installation.bin"));
    public bool HasCheckpoint => File.Exists(Path.Combine(IntegrityDirectory, "checkpoint.bin"));
    public string IntegrityDirectory => Path.Combine(directory, "Integrity");
    private static readonly byte[] Entropy = Encoding.UTF8.GetBytes("Valvra.Configuration.v1");
    private string SettingsPath => Path.Combine(directory, "installation.bin");
    private string BootstrapPath => Path.Combine(directory, "setup-token.sha256");
    private string DraftPath => Path.Combine(directory, "setup-draft.bin");
    private static readonly byte[] DraftEntropy = Encoding.UTF8.GetBytes("Valvra.SetupDraft.v1");
    public bool HasSettings => File.Exists(SettingsPath);
    public bool CanConfigure => File.Exists(BootstrapPath);
    public SetupDraft? ReadDraft()
    {
        lock (writeLock)
        {
            if (!CanConfigure || !File.Exists(DraftPath)) return null;
            if (!OperatingSystem.IsWindows()) throw new PlatformNotSupportedException("Configuration protection requires Windows DPAPI.");
            var plaintext = ProtectedData.Unprotect(File.ReadAllBytes(DraftPath), DraftEntropy, DataProtectionScope.LocalMachine);
            try { return JsonSerializer.Deserialize<SetupDraft>(plaintext)?.Sanitized(); }
            finally { CryptographicOperations.ZeroMemory(plaintext); }
        }
    }
    public void SaveDraft(SetupDraft draft)
    {
        lock (writeLock)
        {
            if (!CanConfigure) throw new AccessDeniedException();
            if (!OperatingSystem.IsWindows()) throw new PlatformNotSupportedException("Configuration protection requires Windows DPAPI.");
            var plaintext = JsonSerializer.SerializeToUtf8Bytes(draft.Sanitized());
            try
            {
                var protectedBytes = ProtectedData.Protect(plaintext, DraftEntropy, DataProtectionScope.LocalMachine);
                ReplaceFile(DraftPath, protectedBytes);
            }
            finally { CryptographicOperations.ZeroMemory(plaintext); }
        }
    }
    public InstallationSettings? ReadSettings()
    {
        using var stream = Load();
        return stream is null ? null : JsonSerializer.Deserialize<InstallationSettings>(stream)
            ?? throw new CryptographicException("Invalid installation settings.");
    }
    internal InstallationSettings ReadForMaintenance(string expectedDigest)
    {
        if (!OperatingSystem.IsWindows()) throw new PlatformNotSupportedException("Configuration protection requires Windows DPAPI.");
        // Verify the exact bytes used by the elevated process, including after the backup pause.
        var encrypted = File.ReadAllBytes(SettingsPath);
        if (!Convert.ToHexString(SHA256.HashData(encrypted)).Equals(expectedDigest, StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("Installationskonfigurationen har ändrats. Läs in uppgraderingsplanen igen.");
        var plaintext = ProtectedData.Unprotect(encrypted, Entropy, DataProtectionScope.LocalMachine);
        try { return JsonSerializer.Deserialize<InstallationSettings>(plaintext) ?? throw new InvalidDataException("Installationskonfigurationen är ogiltig."); }
        finally { CryptographicOperations.ZeroMemory(plaintext); }
    }
    internal sealed record SetupState(Guid InstallationId, long? SettingsRevision, string? CheckpointDirectory);

    internal async Task<SetupState> GetSetupStateAsync(CancellationToken ct)
    {
        // An installed vault must never fall back to empty-vault initialization.
        // A checkpoint without settings can also be an interrupted first installation.
        var settings = ReadSettings();
        var checkpoint = await new FileIntegrityCheckpointStore(IntegrityDirectory).ReadAsync(ct);
        if ((installed && settings is null) || (settings is not null && checkpoint?.Current.InstallationId != settings.Integrity.InstallationId))
            throw new VaultUnavailableException("Installationskonfigurationen eller integritetskontrollpunkten saknas eller stämmer inte.");
        if (checkpoint is not null)
            return new(checkpoint.Current.InstallationId, settings?.SettingsRevision, IntegrityDirectory);
        var id = new Guid(Convert.FromHexString(File.ReadAllText(BootstrapPath).Trim()).AsSpan(0, 16));
        return new(id, null, null);
    }

    public Stream? Load()
    {
        if (!HasSettings) return null;
        if (!OperatingSystem.IsWindows()) throw new PlatformNotSupportedException("Configuration protection requires Windows DPAPI.");
        return new SettingsStream(ProtectedData.Unprotect(File.ReadAllBytes(SettingsPath), Entropy, DataProtectionScope.LocalMachine));
    }

    public string Initialize()
    {
        Directory.CreateDirectory(directory);
        using var lease = AcquireSetupWriter();
        var token = Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
        ReplaceFile(BootstrapPath, Encoding.ASCII.GetBytes(Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(token)))));
        return token;
    }

    public bool ValidateToken(string? token)
    {
        if (!CanConfigure || token is null || token.Length != 64) return false;
        try { return CryptographicOperations.FixedTimeEquals(Convert.FromHexString(File.ReadAllText(BootstrapPath).Trim()), SHA256.HashData(Encoding.UTF8.GetBytes(token))); }
        catch (FormatException) { return false; }
    }

    // Code rotation runs in a separate operator process. Serialize it with
    // publication without writing through an existing service-owned lock file.
    private FileStream AcquireSetupWriter() =>
        new(Path.Combine(directory, "setup.lock"), FileMode.OpenOrCreate, FileAccess.Read, FileShare.None);

    internal async Task CompleteSetupAsync(InstallationSettings settings, SetupState expected, string token, CancellationToken ct)
    {
        using var lease = AcquireSetupWriter();
        if (!ValidateToken(token)) throw new AccessDeniedException();
        var current = await GetSetupStateAsync(ct);
        // Even a new vault must now have its checkpoint, created during bootstrap.
        if (current != (expected with { CheckpointDirectory = IntegrityDirectory })
            || settings.Integrity.InstallationId != current.InstallationId)
            throw new VaultConflictException("Posten har ändrats. Ladda om före nytt försök.");
        Save(settings);
    }

    internal void Save(InstallationSettings settings)
    {
        lock (writeLock) { SaveCore(settings); }
    }
    private void SaveCore(InstallationSettings settings)
    {
        if (!OperatingSystem.IsWindows()) throw new PlatformNotSupportedException("Configuration protection requires Windows DPAPI.");
        settings.SettingsRevision = checked((ReadSettings()?.SettingsRevision ?? 0) + 1);
        var plaintext = JsonSerializer.SerializeToUtf8Bytes(settings);
        try
        {
            Directory.CreateDirectory(directory);
            var protectedBytes = ProtectedData.Protect(plaintext, Entropy, DataProtectionScope.LocalMachine);
            ReplaceFile(SettingsPath, protectedBytes, beforePublish: () =>
            {
                // Finish writing the protected file first. A cleanup failure must
                // never leave a usable setup code beside new settings.
                File.Delete(DraftPath);
                File.Delete(BootstrapPath);
            });
            installed = true;
        }
        finally { CryptographicOperations.ZeroMemory(plaintext); }
    }
    private static void ReplaceFile(string destination, byte[] bytes, Action? beforePublish = null)
    {
        var temporary = Path.Combine(Path.GetDirectoryName(destination)!, Guid.NewGuid().ToString("N") + ".new");
        // Never open an existing service-writable file for writing under the operator's identity.
        var file = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None, 4096, FileOptions.WriteThrough);
        try
        {
            using (file) { file.Write(bytes); file.Flush(true); }
            beforePublish?.Invoke();
            File.Move(temporary, destination, overwrite: true);
        }
        finally { File.Delete(temporary); }
    }
    public DirectorySettings UpdateDirectory(DirectorySettings candidate)
    {
        using var lease = AcquireSetupWriter();
        lock (writeLock)
        {
            var settings = ReadSettings() ?? throw new VaultUnavailableException("Installationen är inte slutförd.");
            if (settings.SettingsRevision != candidate.Revision) throw new VaultConflictException("Posten har ändrats. Ladda om före nytt försök.");
            // Whitelist: preserve database credentials, certificates, test
            // profiles and installation identity; never round-trip them via UI.
            settings.ActiveDirectory = candidate.Options(); SaveCore(settings);
            return DirectorySettings.From(settings);
        }
    }
}
