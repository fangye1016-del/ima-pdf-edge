param([ValidateSet('Save', 'Read')][string]$Mode, [ValidateSet('baidu', 'azure')][string]$Provider)
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Security
$file = Join-Path $PSScriptRoot "$Provider-credentials.bin"
$scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
if ($Mode -eq 'Save') {
    $bytes = [Text.Encoding]::UTF8.GetBytes([Console]::In.ReadToEnd())
    $encrypted = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, $scope)
    $temporary = "$file.$([guid]::NewGuid()).tmp"
    $backup = "$temporary.bak"
    try {
        [IO.File]::WriteAllBytes($temporary, $encrypted)
        if ([IO.File]::Exists($file)) { [IO.File]::Replace($temporary, $file, $backup) }
        else { [IO.File]::Move($temporary, $file) }
    } finally {
        if ([IO.File]::Exists($temporary)) { [IO.File]::Delete($temporary) }
        if ([IO.File]::Exists($backup)) { [IO.File]::Delete($backup) }
    }
} elseif ([IO.File]::Exists($file)) {
    $bytes = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($file), $null, $scope)
    [Console]::Write([Text.Encoding]::UTF8.GetString($bytes))
}
