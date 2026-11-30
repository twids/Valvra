#Requires -RunAsAdministrator
#Requires -Modules WebAdministration
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$PublishedPath,
    [Parameter(Mandatory)][ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9.-]+$')][string]$HostName,
    [Parameter(Mandatory)][string]$HttpsCertificateThumbprint,
    [Parameter(Mandatory)][string]$ServiceAccount,
    [string]$InstallRoot = 'C:\inetpub\Valvra',
    [string]$SiteName = 'Valvra',
    [string]$ApplicationPool = 'Valvra',
    [switch]$PrepareDatabases
)
$ErrorActionPreference = 'Stop'
Import-Module WebAdministration
$sourceRoot = (Resolve-Path -LiteralPath $PublishedPath).Path
$destinationRoot = [System.IO.Path]::GetFullPath($InstallRoot)
if ($destinationRoot -eq [System.IO.Path]::GetPathRoot($destinationRoot)) { throw 'InstallRoot cannot be a drive root.' }
if (-not (Test-Path -LiteralPath (Join-Path $sourceRoot 'Valvra.Web.exe'))) { throw 'Publish the win-x64 application before installation.' }
if (Test-Path -LiteralPath $destinationRoot) { throw 'InstallRoot already exists. For an upgrade, open Upgrade.html in the extracted target package. For a new site, specify an unused InstallRoot.' }
if (Test-Path "IIS:\Sites\$SiteName") { throw 'The IIS website already exists.' }
if (Test-Path "IIS:\AppPools\$ApplicationPool") { throw 'The IIS application pool already exists.' }
$httpsCertificate = Get-Item -LiteralPath "Cert:\LocalMachine\My\$($HttpsCertificateThumbprint.Replace(' ',''))"
if (-not $httpsCertificate.HasPrivateKey) { throw 'HTTPS certificate has no private key.' }
if ($httpsCertificate.NotAfter -le (Get-Date)) { throw 'HTTPS certificate has expired.' }
function Resolve-ServiceAccountSid([string]$Name) {
    if (-not ('Valvra.Setup.WindowsAccount' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;

namespace Valvra.Setup {
    public static class WindowsAccount {
        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool LookupAccountName(string system, string name, byte[] sid,
            ref uint sidSize, StringBuilder domain, ref uint domainLength, out int sidType);

        public static SecurityIdentifier ResolveServiceSid(string name) {
            uint sidSize = 0, domainLength = 0;
            int sidType;
            LookupAccountName(null, name, null, ref sidSize, null, ref domainLength, out sidType);
            int error = Marshal.GetLastWin32Error();
            if (error != 122) throw new Win32Exception(error); // ERROR_INSUFFICIENT_BUFFER
            var sid = new byte[sidSize];
            var domain = new StringBuilder((int)domainLength);
            if (!LookupAccountName(null, name, sid, ref sidSize, domain, ref domainLength, out sidType))
                throw new Win32Exception(Marshal.GetLastWin32Error());

            // Windows can classify managed service accounts as users or computer principals.
            const int SidTypeUser = 1, SidTypeComputer = 9;
            if (sidType != SidTypeUser && !(sidType == SidTypeComputer && name.EndsWith("$", StringComparison.Ordinal)))
                throw new ArgumentException("Select an individual Windows service account or a managed service account.");
            return new SecurityIdentifier(sid, 0);
        }
    }
}
'@
    }
    return [Valvra.Setup.WindowsAccount]::ResolveServiceSid($Name)
}
$account = Resolve-ServiceAccountSid $ServiceAccount
$ServiceAccount = $account.Translate([System.Security.Principal.NTAccount]).Value
$isManagedServiceAccount = $ServiceAccount.EndsWith('$')
$servicePassword = ''
if (-not $isManagedServiceAccount) {
    $credential = Get-Credential -UserName $ServiceAccount -Message 'Credentials for the IIS service identity (prefer dMSA/gMSA).'
    if ($null -eq $credential) { throw 'Service identity credentials are required.' }
    $servicePassword = $credential.GetNetworkCredential().Password
}

if ($PrepareDatabases) {
    $draftFile = [IO.Path]::GetTempFileName()
    try {
        & (Join-Path $sourceRoot 'Valvra.Setup.exe') --database install $ServiceAccount $draftFile
        if ($LASTEXITCODE -ne 0) { throw 'Database setup stopped before IIS installation.' }
        $databaseDraft = [IO.File]::ReadAllText($draftFile)
    } finally { Remove-Item -LiteralPath $draftFile -Force }
}
function Set-DirectoryAcl([string]$Path, [System.Security.AccessControl.FileSystemRights]$ServiceRights) {
    $acl = New-Object System.Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true, $false)
    $inheritance = [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
    foreach ($sid in @('S-1-5-18','S-1-5-32-544')) {
        $identity = New-Object System.Security.Principal.SecurityIdentifier($sid)
        $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($identity, 'FullControl', $inheritance, 'None', 'Allow')
        $acl.AddAccessRule($rule)
    }
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($account, $ServiceRights, $inheritance, 'None', 'Allow')
    $acl.AddAccessRule($rule)
    Set-Acl -LiteralPath $Path -AclObject $acl
}
New-Item -ItemType Directory -Path $destinationRoot | Out-Null
Set-DirectoryAcl $destinationRoot ([System.Security.AccessControl.FileSystemRights]::ReadAndExecute)
Get-ChildItem -LiteralPath $sourceRoot -Force | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $destinationRoot -Recurse }
$settingsFile = Join-Path $destinationRoot 'appsettings.json'
$settings = Get-Content -LiteralPath $settingsFile -Raw | ConvertFrom-Json
$settings.AllowedHosts = $HostName
[System.IO.File]::WriteAllText($settingsFile, ($settings | ConvertTo-Json -Depth 20), (New-Object System.Text.UTF8Encoding($false)))
$configurationRoot = Join-Path $destinationRoot 'App_Data'
New-Item -ItemType Directory -Path $configurationRoot -Force | Out-Null

function Grant-PrivateKeyRead($Certificate) {
    $rsa = [System.Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPrivateKey($Certificate)
    try {
        if ($rsa -is [System.Security.Cryptography.RSACng]) {
            $keyPath = Join-Path $env:ProgramData "Microsoft\Crypto\Keys\$($rsa.Key.UniqueName)"
        } elseif ($rsa -is [System.Security.Cryptography.RSACryptoServiceProvider]) {
            $keyPath = Join-Path $env:ProgramData "Microsoft\Crypto\RSA\MachineKeys\$($rsa.CspKeyContainerInfo.UniqueKeyContainerName)"
        } else { throw 'Unsupported private key provider.' }
        $keyAcl = Get-Acl -LiteralPath $keyPath
        $keyAcl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($account, 'Read', 'Allow')))
        Set-Acl -LiteralPath $keyPath -AclObject $keyAcl
    } finally { if ($null -ne $rsa) { $rsa.Dispose() } }
}
$encryption = New-SelfSignedCertificate -Subject 'CN=Valvra Encryption' -CertStoreLocation Cert:\LocalMachine\My `
    -KeyAlgorithm RSA -KeyLength 3072 -HashAlgorithm SHA256 -KeyUsage KeyEncipherment -KeyExportPolicy Exportable `
    -NotAfter (Get-Date).AddYears(5) -Type Custom
$audit = New-SelfSignedCertificate -Subject 'CN=Valvra Audit Signing' -CertStoreLocation Cert:\LocalMachine\My `
    -KeyAlgorithm RSA -KeyLength 3072 -HashAlgorithm SHA256 -KeyUsage DigitalSignature -KeyExportPolicy Exportable `
    -NotAfter (Get-Date).AddYears(5) -Type Custom
Grant-PrivateKeyRead $encryption
Grant-PrivateKeyRead $audit
$integrity = New-SelfSignedCertificate -Subject 'CN=Valvra Integrity Signing' -CertStoreLocation Cert:\LocalMachine\My `
    -KeyAlgorithm RSA -KeyLength 3072 -HashAlgorithm SHA256 -KeyUsage DigitalSignature -KeyExportPolicy Exportable `
    -NotAfter (Get-Date).AddYears(5) -Type Custom
Grant-PrivateKeyRead $integrity

# Finish privileged setup-file writes before granting the application write access or starting IIS.
Push-Location $destinationRoot
try {
    & (Join-Path $destinationRoot 'Valvra.Web.exe') --initialize-setup
    if ($LASTEXITCODE -ne 0) { throw 'Setup code initialization failed.' }
} finally { Pop-Location }
if ($PrepareDatabases) {
    $draftFile = [IO.Path]::GetTempFileName()
    try {
        [IO.File]::WriteAllText($draftFile, $databaseDraft)
        & (Join-Path $sourceRoot 'Valvra.Setup.exe') --seed-draft $configurationRoot $draftFile $HostName $encryption.Thumbprint $audit.Thumbprint $integrity.Thumbprint
        if ($LASTEXITCODE -ne 0) { throw 'Database setup completed, but setup draft creation failed.' }
    } finally { Remove-Item -LiteralPath $draftFile -Force }
}
Set-DirectoryAcl $configurationRoot ([System.Security.AccessControl.FileSystemRights]::Modify)

New-WebAppPool -Name $ApplicationPool | Out-Null
Set-ItemProperty "IIS:\AppPools\$ApplicationPool" -Name managedRuntimeVersion -Value ''
Set-ItemProperty "IIS:\AppPools\$ApplicationPool" -Name processModel -Value @{ identityType = 3; userName = $ServiceAccount; password = $servicePassword; loadUserProfile = $true; maxProcesses = 1 }
$servicePassword = $null
# Commit the new site in a stopped state so a partial install cannot serve requests.
$manager = New-Object Microsoft.Web.Administration.ServerManager
try {
    $site = $manager.Sites.Add($SiteName, 'https', "*:443:$HostName", $destinationRoot)
    $site.ServerAutoStart = $false
    $site.Applications['/'].ApplicationPoolName = $ApplicationPool
    $manager.CommitChanges()
} finally { $manager.Dispose() }
Set-WebBinding -Name $SiteName -BindingInformation "*:443:$HostName" -PropertyName sslFlags -Value 1
(Get-WebBinding -Name $SiteName -Protocol https).AddSslCertificate($httpsCertificate.Thumbprint, 'My')
Set-WebConfigurationProperty -Filter '/system.webServer/security/authentication/anonymousAuthentication' -Name enabled -Value $false -Location $SiteName
Set-WebConfigurationProperty -Filter '/system.webServer/security/authentication/windowsAuthentication' -Name enabled -Value $true -Location $SiteName
Set-WebConfigurationProperty -Filter '/system.webServer/security/authentication/windowsAuthentication' -Name useAppPoolCredentials -Value $true -Location $SiteName
$protection = '/system.webServer/security/authentication/windowsAuthentication/extendedProtection'
Set-WebConfigurationProperty -Filter $protection -Name tokenChecking -Value 'Require' -Location $SiteName
# Protect configuration/private backup extensions independently of the application's static-file settings.
$hidden = Get-WebConfiguration -Filter '/system.webServer/security/requestFiltering/hiddenSegments/add' -Location $SiteName
if (-not ($hidden | Where-Object { $_.segment -eq 'App_Data' })) {
    Add-WebConfigurationProperty -Filter '/system.webServer/security/requestFiltering/hiddenSegments' -Name '.' -Value @{ segment = 'App_Data' } -Location $SiteName
}

Start-Website -Name $SiteName
Set-ItemProperty "IIS:\Sites\$SiteName" -Name serverAutoStart -Value $true

if ($PrepareDatabases) {
    Write-Host 'Enter the installation code in the web wizard and load the saved draft to use the prepared databases and certificates.'
}
Write-Host "Encryption certificate: $($encryption.Thumbprint)"
Write-Host "Audit signing certificate: $($audit.Thumbprint)"
Write-Host "Integrity signing certificate: $($integrity.Thumbprint)"
Write-Host "Open https://$HostName/setup and complete installation. Back up the three private keys separately before production use."
