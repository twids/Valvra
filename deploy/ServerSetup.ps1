#Requires -RunAsAdministrator
#Requires -Modules WebAdministration
[CmdletBinding()]
param([ValidateSet('install','upgrade','plan')][string]$Action)
$ErrorActionPreference = 'Stop'
Import-Module WebAdministration
Add-Type -Path (Join-Path $env:windir 'System32\inetsrv\Microsoft.Web.Administration.dll')

function Ask([string]$Label, [string]$Default) {
    $prompt = if ($Default) { "$Label [$Default]" } else { $Label }
    $answer = Read-Host $prompt
    if ([string]::IsNullOrWhiteSpace($answer)) {
        if ($Default) { return $Default }
        throw "Värdet krävs för $Label."
    }
    $answer.Trim()
}
function Full-Path([string]$Path) {
    if (-not [IO.Path]::IsPathRooted($Path)) { throw "En absolut sökväg krävs: $Path" }
    [IO.Path]::GetFullPath($Path).TrimEnd('\')
}
function Is-Within([string]$Child, [string]$Parent) {
    ($Child -eq $Parent) -or $Child.StartsWith($Parent + '\', [StringComparison]::OrdinalIgnoreCase)
}
function Assert-PhysicalPath([string]$Path) {
    $item = $Path
    while ($item) {
        if ((Test-Path -LiteralPath $item) -and ((Get-Item -LiteralPath $item -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "Sökvägen innehåller en filsystemslänk: $item"
        }
        $item = [IO.Path]::GetDirectoryName($item)
    }
}
function Assert-Separate([string]$Destination) {
    Assert-PhysicalPath $Destination
    if ($Destination.Length -le 3 -or (Is-Within $Destination $package) -or (Is-Within $package $Destination)) {
        throw 'Välj separata kataloger för paketet och installationen.'
    }
}
function Get-PackageFiles([string]$Directory) {
    foreach ($entry in (Get-ChildItem -LiteralPath $Directory -Force)) {
        if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Paketet innehåller en filsystemslänk: $($entry.Name)" }
        if ($Directory -eq $package -and $entry.Name -in @('App_Data','app_offline.htm','.git','installation.bin')) { throw 'Använd ett rent uppackat installationspaket.' }
        if ($entry.PSIsContainer) { Get-PackageFiles $entry.FullName } else { $entry }
    }
}
function Invoke-Database([string]$Step) {
    & (Join-Path $package 'Valvra.Setup.exe') --database $Step $config $account $settingsHash $operatorTls
    if ($LASTEXITCODE -ne 0) { throw 'Databassteget kunde inte slutföras.' }
}
function Confirm-DatabaseTarget {
    # Describe decrypts the pinned configuration locally. Authentication follows operator consent.
    $databaseTarget = (Invoke-Database 'describe') | ConvertFrom-Json
    Write-Host "Valvdatabas: $($databaseTarget.DisplayName)"
    Write-Host "Driftkonto i databasen: $($databaseTarget.Runtime)"
    Write-Host 'Kontrollera server, databas och driftkonto mot den avsedda installationen innan underhållskontot ansluter.'
    $prompt = 'Anslut med certifikatkontroll? (J/ja, Retur avbryter)'
    if ($databaseTarget.RuntimeTrustsSqlCertificate) {
        Write-Host 'Driftkontot har ett SQL-certifikatundantag. Underhållskontot kontrollerar normalt servercertifikatet.'
        $prompt += ', eller LITA för att uttryckligen godta SQL-serverns overifierade certifikat denna gång'
    }
    $approval = ([string](Read-Host $prompt)).Trim()
    if ($approval -in @('j','ja','y','yes')) { return 'verify' }
    if ($approval -ceq 'LITA' -and $databaseTarget.RuntimeTrustsSqlCertificate) { return 'trust-sql' }
    return $null
}
function Wait-PoolStopped([string]$Name, $Workers) {
    $limit = (Get-Date).AddSeconds(90)
    do {
        $active = @($Workers | Where-Object { $_ -and -not $_.HasExited })
        if ((Get-WebAppPoolState -Name $Name).Value -eq 'Stopped' -and !$active.Count) {
            $snapshot = New-Object Microsoft.Web.Administration.ServerManager
            try {
                if (!@($snapshot.WorkerProcesses | Where-Object AppPoolName -eq $Name).Count) { return }
            } finally { $snapshot.Dispose() }
        }
        Start-Sleep -Milliseconds 500
    } while ((Get-Date) -lt $limit)
    throw 'IIS-arbetsprocessen har inte avslutats. Databasen har inte migrerats.'
}

try {
    $package = Full-Path $PSScriptRoot
    Assert-PhysicalPath $package
    foreach ($required in 'Valvra.Setup.exe','Valvra.Web.exe','Valvra.Web.dll','web.config','Install-Iis.ps1','deploy\audit-sqlserver.sql','deploy\audit-postgresql.sql') {
        if (-not [IO.File]::Exists((Join-Path $package $required))) { throw "Paketet saknar $required." }
    }
    $files = @(Get-PackageFiles $package)
    if (!$Action) {
        Write-Host '1  Installera en ny IIS-webbplats och förbered databaserna'
        Write-Host '2  Uppgradera en befintlig webbplats och migrera valvdatabasen'
        Write-Host '3  Visa uppgraderingsplan för en befintlig webbplats'
        $Action = switch (Ask 'Välj 1, 2 eller 3') { '1' { 'install' } '2' { 'upgrade' } '3' { 'plan' } default { throw 'Ogiltigt val.' } }
    }
    $siteName = Ask 'IIS-webbplats' 'Valvra'
    if ($siteName -notmatch '^[\p{L}\p{N} _.-]+$') { throw 'Webbplatsnamnet innehåller ogiltiga tecken.' }
    if ($Action -eq 'install') {
        $destination = Full-Path (Ask 'Installationsmapp' 'C:\inetpub\Valvra')
        Assert-Separate $destination
        if ($env:VALVRA_CONFIG_DIR) { throw 'Nyinstallation använder App_Data. Ta bort VALVRA_CONFIG_DIR från setup-processens miljö innan du fortsätter.' }
        $hostname = Ask 'DNS-namn för HTTPS'
        $cert = Ask 'Tumavtryck för HTTPS-certifikatet i LocalMachine\My'
        $account = Ask 'IIS-tjänstekonto (DOMÄN\konto)'
        Write-Host "Ny webbplats $siteName i $destination för https://$hostname med tjänstekontot $account."
        & (Join-Path $package 'Install-Iis.ps1') -PublishedPath $package -HostName $hostname -HttpsCertificateThumbprint $cert -ServiceAccount $account -ApplicationPool $siteName -SiteName $siteName -InstallRoot $destination -PrepareDatabases
        exit 0
    }

    $manager = New-Object Microsoft.Web.Administration.ServerManager
    try {
        $site = $manager.Sites[$siteName]
        if ($null -eq $site) { throw "Webbplatsen $siteName saknas." }
        $app = $site.Applications['/']
        $pool = $app.ApplicationPoolName
        $poolConfig = $manager.ApplicationPools[$pool]
        $account = $poolConfig.ProcessModel.UserName
        if (!$account) { throw 'Den här uppgraderingen kräver ett uttryckligt IIS-tjänstekonto.' }
        $destination = Full-Path ([Environment]::ExpandEnvironmentVariables($app.VirtualDirectories['/'].PhysicalPath))
        Assert-Separate $destination
        foreach ($otherSite in $manager.Sites) {
            foreach ($other in $otherSite.Applications) {
                if ($otherSite.Name -eq $siteName -and $other.Path -eq '/') { continue }
                if ($otherSite.Name -eq $siteName -or $other.ApplicationPoolName -eq $pool) { throw 'Setup kräver en dedikerad webbplats och programpool.' }
                foreach ($dir in $other.VirtualDirectories) {
                    $otherRoot = Full-Path ([Environment]::ExpandEnvironmentVariables($dir.PhysicalPath))
                    if ((Is-Within $otherRoot $destination) -or (Is-Within $destination $otherRoot)) { throw 'En annan IIS-applikation använder installationsmappen.' }
                }
            }
        }
        if ($app.VirtualDirectories.Count -ne 1) { throw 'Webbplatsen har ytterligare virtuella kataloger. Använd den manuella uppgraderingen.' }
        $installedDll = Join-Path $destination 'Valvra.Web.dll'
        $webConfig = Join-Path $destination 'web.config'
        Assert-PhysicalPath $webConfig
        if (!(Test-Path -LiteralPath $installedDll) -or !(Test-Path -LiteralPath $webConfig)) { throw 'Målet är inte en befintlig IIS-installation av Valvra.' }
        $oldVersion = [Reflection.AssemblyName]::GetAssemblyName($installedDll).Version
        $newVersion = [Reflection.AssemblyName]::GetAssemblyName((Join-Path $package 'Valvra.Web.dll')).Version
        if ($oldVersion -gt $newVersion) { throw 'Det installerade programmet är nyare än paketet.' }
        $config = [Environment]::GetEnvironmentVariable('VALVRA_CONFIG_DIR','Machine')
        foreach ($setting in $poolConfig.GetCollection('environmentVariables')) {
            if ($setting.GetAttributeValue('name') -eq 'VALVRA_CONFIG_DIR') { $config = $setting.GetAttributeValue('value') }
        }
        $hosting = $manager.GetWebConfiguration($siteName).GetSection('system.webServer/aspNetCore')
        if ([IO.Path]::GetFileName($hosting.GetAttributeValue('processPath')) -ne 'Valvra.Web.exe') { throw 'IIS startar inte Valvra.Web.exe i denna webbplats.' }
        foreach ($setting in $hosting.GetCollection('environmentVariables')) {
            if ($setting.GetAttributeValue('name') -eq 'VALVRA_CONFIG_DIR') { $config = $setting.GetAttributeValue('value') }
        }
        if (!$config) { $config = Join-Path $destination 'App_Data' }
        $config = Full-Path ([Environment]::ExpandEnvironmentVariables($config))
        Assert-PhysicalPath $config
        if ((Is-Within $package $config) -or (Is-Within $config $package) -or (Is-Within $destination $config)) { throw 'Konfigurationsmappen överlappar programmet eller paketet.' }
    } finally { $manager.Dispose() }

    Write-Host "Webbplats: $siteName   Programpool: $pool"
    $installedBuild = [Diagnostics.FileVersionInfo]::GetVersionInfo($installedDll).ProductVersion
    $packageBuild = [Diagnostics.FileVersionInfo]::GetVersionInfo((Join-Path $package 'Valvra.Web.dll')).ProductVersion
    Write-Host "Program: $destination"
    Write-Host "Installerad byggversion: $installedBuild"
    Write-Host "Paketets byggversion:   $packageBuild"
    Write-Host "Skyddad konfiguration: $config"
    $copy = foreach ($file in $files) {
        $relative = $file.FullName.Substring($package.Length + 1)
        $target = Join-Path $destination $relative
        if ((Is-Within $target $config) -or $relative -eq 'web.config' -or ($relative -like 'appsettings*.json' -and (Test-Path -LiteralPath $target))) { continue }
        Assert-PhysicalPath $target
        [pscustomobject]@{ Source = $file.FullName; Target = $target }
    }
    $settingsPath = Join-Path $config 'installation.bin'
    Assert-PhysicalPath $settingsPath
    Assert-PhysicalPath (Join-Path $config 'Integrity\checkpoint.bin')
    $settingsHash = (Get-FileHash -LiteralPath $settingsPath -Algorithm SHA256).Hash
    $operatorTls = 'verify'
    $operatorTls = Confirm-DatabaseTarget
    if (!$operatorTls) { Write-Host 'Avbrutet före databasanslutningen.'; exit 0 }
    Invoke-Database 'inspect'
    $offline = Join-Path $destination 'app_offline.htm'
    Assert-PhysicalPath $offline
    $marker = '<!-- Valvra.Setup -->'
    $initialState = (Get-WebAppPoolState -Name $pool).Value
    if ($initialState -notin 'Started','Stopped') { throw 'IIS-poolen byter tillstånd. Vänta tills den har startat eller stoppat.' }
    $resume = $initialState -eq 'Started'
    $continuing = [IO.File]::Exists($offline)
    if ($continuing) {
        $existing = [IO.File]::ReadAllText($offline)
        if (!$existing.StartsWith($marker)) { throw 'Webbplatsen har en befintlig app_offline.htm. Kontrollera pågående underhåll.' }
        $resume = $existing.Contains('<!-- restart -->')
        Write-Host 'En tidigare avbruten uppgradering väntar på att återupptas.'
    }
    Write-Host "Programpoolens nuvarande läge: $initialState"
    Write-Host "Programfiler som ingår i filbytet: $(@($copy).Count)"
    if ($Action -eq 'plan') {
        Write-Host 'Planen är klar. Starta Valvra.Setup.exe upgrade från samma paket när du vill genomföra uppgraderingen.'
        exit 0
    }
    if ((Ask 'Skriv STOPPA för att ta webbplatsen ur drift') -cne 'STOPPA') { throw 'Avbrutet före driftstoppet.' }
    $offlinePage = "$marker<p>Valvra uppgraderas. Försök igen senare.</p>"
    if ($resume) { $offlinePage += '<!-- restart -->' }
    $manager = New-Object Microsoft.Web.Administration.ServerManager
    try {
        $workers = @($manager.WorkerProcesses | Where-Object AppPoolName -eq $pool | ForEach-Object { Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue })
        [IO.File]::WriteAllText($offline, $offlinePage)
        if ((Get-WebAppPoolState -Name $pool).Value -ne 'Stopped') { Stop-WebAppPool -Name $pool }
        Wait-PoolStopped $pool $workers
    } finally { $manager.Dispose() }
    Write-Host 'Programpoolen är stoppad. Säkerställ en återställningsbar kopia av den nu stoppade installationen: valv, audit, hela App_Data, program, konfiguration och certifikat.'
    $confirmation = Read-Host 'Skriv UPPGRADERA när kopiorna är klara eller tryck Retur för att avbryta'
    if ($confirmation -cne 'UPPGRADERA') {
        if ($continuing) { throw 'Avbrutet. Det tidigare underhållet är fortfarande aktivt.' }
        if ($resume) { Start-WebAppPool -Name $pool }
        Remove-Item -LiteralPath $offline
        Write-Host 'Avbrutet före migrering. Webbplatsens tidigare driftläge är återställt.'
        exit 0
    }
    if ((Get-FileHash -LiteralPath $settingsPath -Algorithm SHA256).Hash -ne $settingsHash) { throw 'Installationskonfigurationen har ändrats. Starta om setup och kontrollera databasmålet.' }
    Invoke-Database 'upgrade'
    Write-Host 'Installerar programfiler ...'
    foreach ($file in $copy) {
        [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($file.Target))
        [IO.File]::Copy($file.Source, $file.Target, $true)
    }
    if ($resume) { Start-WebAppPool -Name $pool }
    Remove-Item -LiteralPath $offline
    if ($resume) { Write-Host 'Programpoolen har startats. Logga in och verifiera valv och audit.' }
    else { Write-Host 'Uppgraderingen är klar. Programpoolen var stoppad före underhållet och är fortsatt stoppad.' }
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    if ($offline -and [IO.File]::Exists($offline)) { [Console]::Error.WriteLine('Underhållssidan ligger kvar. Åtgärda felet och kör samma paket igen, eller följ återställningsguiden.') }
    exit 1
}
