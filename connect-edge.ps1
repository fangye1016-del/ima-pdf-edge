$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
if (-not (Test-Path -LiteralPath (Join-Path $root 'ima凭证.xml'))) {
    throw '请先用启动工具配置 ima 凭证并选择知识库。'
}
$node = (Get-Command node.exe).Source
[IO.File]::WriteAllText((Join-Path $root 'edge-node.txt'), $node, [Text.UTF8Encoding]::new($false))
$hostPath = Join-Path $root 'edge-host.exe'
$compiler = Join-Path $env:windir 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$wpf = Join-Path (Split-Path $compiler) 'WPF'
$client = Join-Path $wpf 'UIAutomationClient.dll'
$types = Join-Path $wpf 'UIAutomationTypes.dll'
& $compiler /nologo /codepage:65001 /target:winexe "/reference:$client" "/reference:$types" "/out:$hostPath" (Join-Path $root 'edge-host.cs')
if ($LASTEXITCODE -ne 0) { throw '本机组件编译失败。' }
$hostManifest = Join-Path $root 'edge-host.json'
$data = @{
    name='com.codex.ima_pdf'
    description='Send completed PDFs to ima'
    path=$hostPath
    type='stdio'
    allowed_origins=@('chrome-extension://gahdojhdfjjobhacbkgkfhofplehfpam/')
}
[IO.File]::WriteAllText($hostManifest, ($data | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Software\Microsoft\Edge\NativeMessagingHosts\com.codex.ima_pdf')
try { $key.SetValue('', $hostManifest, [Microsoft.Win32.RegistryValueKind]::String) }
finally { $key.Dispose() }
Write-Host 'Edge 本机组件已注册。'
