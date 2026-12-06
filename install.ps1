#Requires -Version 7.2
[CmdletBinding(SupportsShouldProcess)]
param(
    [Parameter(Mandatory)]
    [ValidatePattern('(?i)\A[A-F0-9]{6}(?:-[A-F0-9]{6}){2}\z')]
    [string] $BillingAccountId
)

$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'This installer requires Windows.' }
$account = $BillingAccountId.ToUpperInvariant()
$data = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'OpenCode\GeminiBalance'
$edge = Join-Path $data 'edge-extension'
$hostDir = Join-Path $data 'Native'
$openCode = Join-Path $env:USERPROFILE '.config\opencode\plugins\gemini-balance-local'
$nativeProject = Join-Path $PSScriptRoot 'native\GeminiBalanceHost.csproj'
$publish = Join-Path $PSScriptRoot 'native\publish'
$hostName = 'com.opencodex.gemini_balance'
$registry = "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$hostName"

if (-not $PSCmdlet.ShouldProcess($data, 'Build and install the current-user Edge host, extension files and OpenCode plugin')) { return }

function Save-LocalJson([string] $Path, $Value) {
    $temp = "$Path.$([Guid]::NewGuid().ToString('N')).tmp"
    try {
        [IO.File]::WriteAllText($temp, ($Value | ConvertTo-Json -Depth 12), [Text.UTF8Encoding]::new($false))
        [IO.File]::Move($temp, $Path, $true)
    }
    finally {
        if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) }
    }
}

Push-Location -LiteralPath $PSScriptRoot
try {
    npm.cmd ci --legacy-peer-deps --ignore-scripts --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw 'npm ci failed.' }
    npm.cmd run build
    if ($LASTEXITCODE -ne 0) { throw 'OpenCode plugin build failed.' }
    dotnet publish $nativeProject --configuration Release --output $publish
    if ($LASTEXITCODE -ne 0) { throw 'Native messaging host build failed.' }
}
finally { Pop-Location }

$edgeManifestPath = Join-Path $edge 'manifest.json'
$publicKey = $null
if (Test-Path -LiteralPath $edgeManifestPath) {
    $previousManifest = Get-Content -LiteralPath $edgeManifestPath -Raw | ConvertFrom-Json
    $publicKey = $previousManifest.key
}
if (-not $publicKey) {
    $rsa = [Security.Cryptography.RSA]::Create(2048)
    try { $publicKey = [Convert]::ToBase64String($rsa.ExportSubjectPublicKeyInfo()) }
    finally { $rsa.Dispose() }
}
$publicKeyBytes = [Convert]::FromBase64String($publicKey)
$hexId = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($publicKeyBytes)).Substring(0, 32)
$extensionId = -join ($hexId.ToCharArray() | ForEach-Object {
    [char]([int][char]'a' + [Convert]::ToInt32([string]$_, 16))
})

$templateId = 'AAAAAA-BBBBBB-CCCCCC'
$manifest = (Get-Content -LiteralPath (Join-Path $PSScriptRoot 'edge\manifest.json') -Raw).Replace($templateId, $account) | ConvertFrom-Json -AsHashtable
$manifest.key = $publicKey

[void](New-Item -ItemType Directory -Path $data, $edge, $hostDir, (Join-Path $openCode 'dist') -Force)
$lock = $null
try {
    try {
        $lock = [IO.File]::Open((Join-Path $data 'native.lock'), 'OpenOrCreate', 'Write', 'None')
    }
    catch [IO.IOException] { throw 'Disable the existing Gemini balance extension in Edge and rerun the installer.' }

    $settingsPath = Join-Path $data 'settings.json'
    $oldAccount = $null
    if (Test-Path -LiteralPath $settingsPath) {
        $oldAccount = (Get-Content -LiteralPath $settingsPath -Raw | ConvertFrom-Json).billingAccountId
    }
    $statePath = Join-Path $data 'state.json'
    if ($oldAccount -ne $account -and [IO.File]::Exists($statePath)) {
        $archive = Join-Path $data "state-$([Guid]::NewGuid().ToString('N')).json"
        [IO.File]::Move($statePath, $archive)
    }

    foreach ($file in @('background.js', 'read-balance.js')) {
        $value = Get-Content -LiteralPath (Join-Path $PSScriptRoot "edge\$file") -Raw
        [IO.File]::WriteAllText((Join-Path $edge $file), $value.Replace($templateId, $account), [Text.UTF8Encoding]::new($false))
    }
    Save-LocalJson $edgeManifestPath $manifest

    foreach ($file in @('GeminiBalanceHost.exe', 'GeminiBalanceHost.dll', 'GeminiBalanceHost.deps.json', 'GeminiBalanceHost.runtimeconfig.json')) {
        Copy-Item -LiteralPath (Join-Path $publish $file) -Destination (Join-Path $hostDir $file) -Force
    }
    $hostManifestPath = Join-Path $hostDir "$hostName.json"
    Save-LocalJson $hostManifestPath @{
        name = $hostName
        description = 'Local OpenCode Gemini balance bridge'
        path = Join-Path $hostDir 'GeminiBalanceHost.exe'
        type = 'stdio'
        allowed_origins = @("chrome-extension://$extensionId/")
    }
    if (-not (Test-Path -LiteralPath $registry)) { [void](New-Item -Path $registry -Force) }
    Set-Item -LiteralPath $registry -Value $hostManifestPath

    Save-LocalJson $settingsPath @{ billingAccountId = $account }
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'dist\gui-experimental.cjs') -Destination (Join-Path $openCode 'dist\gui-experimental.cjs') -Force
    Save-LocalJson (Join-Path $openCode 'package.json') @{
        name = 'gemini-balance-local'
        version = '1.1.0'
        private = $true
        type = 'module'
        exports = @{ './gui-experimental' = './dist/gui-experimental.cjs' }
    }
}
finally {
    if ($lock) { $lock.Dispose() }
}

Write-Output "In Edge, open edge://extensions and load the unpacked extension directory: $edge"
Write-Output "The extension ID should be $extensionId. Reload it there if it is already installed."
Write-Output 'In OpenCode Desktop, reopen the app if needed and run /gemini-balance.'
