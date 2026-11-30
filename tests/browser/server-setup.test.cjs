const {test} = require('node:test');
const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');

function runIsolatedPowerShell(lines) {
    const result = spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(lines.join('\n'),'utf16le').toString('base64')],{encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);
}

// Run only the confirmation function in isolation, with a synthetic local description.
test('maintenance connection requires consent and the TLS exception requires a separate choice', {skip:process.platform !== 'win32'}, () => {
    runIsolatedPowerShell([
        "$ErrorActionPreference='Stop'",
        "$tokens=$null; $errors=$null",
        "$path=(Resolve-Path -LiteralPath 'deploy/ServerSetup.ps1').ProviderPath",
        "$ast=[System.Management.Automation.Language.Parser]::ParseFile($path,[ref]$tokens,[ref]$errors)",
        "if ($errors.Count) {throw 'Invalid installer script'}",
        "$fn=$ast.Find({param($s) $s -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $s.Name -eq 'Confirm-DatabaseTarget'},$true)",
        ". ([scriptblock]::Create($fn.Extent.Text))",
        "function Invoke-Database($step) { if ($step -ne 'describe') {throw 'Unexpected database request'}; @{DisplayName='db / Vault';Runtime='app';RuntimeTrustsSqlCertificate=$exception} | ConvertTo-Json -Compress }",
        "function Read-Host($prompt) {return $answer}",
        "foreach ($sample in @(@('J',$false,'verify'),@('ja',$true,'verify'),@('Ja',$false,'verify'),@('',$true,$null),@('nej',$false,$null),@('LITA',$false,$null),@('LITA',$true,'trust-sql'),@('lita',$true,$null))) {",
        "    $answer,$exception,$expected=$sample",
        "    if ((Confirm-DatabaseTarget) -ne $expected) {throw 'Unexpected consent result'}",
        "}"
    ]);
});

test('all new sites require channel binding before startup', {skip:process.platform !== 'win32'}, () => {
    runIsolatedPowerShell([
        "$ErrorActionPreference='Stop'",
        "$tokens=$null; $errors=$null",
        "$path=(Resolve-Path -LiteralPath 'deploy/Install-Iis.ps1').ProviderPath",
        "$ast=[System.Management.Automation.Language.Parser]::ParseFile($path,[ref]$tokens,[ref]$errors)",
        "if ($errors.Count) {throw 'Invalid installer script'}",
        "$stage=$ast.EndBlock.Statements | Where-Object {$_.Extent.Text -match '\\.ServerAutoStart = \\$false[\\s\\S]*\\.CommitChanges\\(\\)'}",
        "$policy=$ast.EndBlock.Statements | Where-Object {$_.Extent.Text -match '^Set-WebConfigurationProperty -Filter \\$protection -Name tokenChecking -Value ''Require'''}",
        "$start=$ast.EndBlock.Statements | Where-Object {$_.Extent.Text -match '^Start-Website '}",
        "if (!$stage -or !$policy -or !$start -or $stage.Extent.EndOffset -ge $policy.Extent.StartOffset -or $policy.Extent.EndOffset -ge $start.Extent.StartOffset) {throw 'Missing unconditional channel-binding configuration before startup'}"
    ]);
});

test('service account resolution returns the individual SID and rejects Windows groups', {skip:process.platform !== 'win32'}, () => {
    runIsolatedPowerShell([
        "$ErrorActionPreference='Stop'",
        "$tokens=$null; $errors=$null",
        "$path=(Resolve-Path -LiteralPath 'deploy/Install-Iis.ps1').ProviderPath",
        "$ast=[System.Management.Automation.Language.Parser]::ParseFile($path,[ref]$tokens,[ref]$errors)",
        "if ($errors.Count) {throw 'Invalid installer script'}",
        "$fn=$ast.Find({param($s) $s -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $s.Name -eq 'Resolve-ServiceAccountSid'},$true)",
        ". ([scriptblock]::Create($fn.Extent.Text))",
        "$user=Get-CimInstance Win32_UserAccount -Filter \"LocalAccount=True AND SID LIKE '%-500'\"",
        "if (!$user -or (Resolve-ServiceAccountSid ($user.Domain + '\\' + $user.Name)).Value -ne $user.SID) {throw 'Local user SID was not preserved'}",
        "foreach ($sid in 'S-1-5-32-545','S-1-1-0') {",
        "    $group=([Security.Principal.SecurityIdentifier]$sid).Translate([Security.Principal.NTAccount]).Value",
        "    try {$null=Resolve-ServiceAccountSid $group} catch {if ($_.Exception.GetBaseException() -is [ArgumentException]) {continue}; throw}",
        "    throw 'A group was accepted as an individual service account'",
        "}",
        "exit 0"
    ]);
});
