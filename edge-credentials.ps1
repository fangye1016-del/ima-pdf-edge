$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$c = Import-Clixml -LiteralPath (Join-Path $PSScriptRoot 'ima凭证.xml')
@{id=$c.UserName; key=$c.GetNetworkCredential().Password.Trim()} | ConvertTo-Json -Compress
