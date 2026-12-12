param([switch]$SetupOnly)
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$credentialFile = Join-Path $PSScriptRoot 'ima凭证.xml'
$configFile = Join-Path $PSScriptRoot '配置.json'
$engine = Join-Path $PSScriptRoot 'ima-pdf.cjs'
$mutex = [Threading.Mutex]::new($false, 'Local\CodexImaPdfUpload')
$locked = $false
try {
    try { $locked = $mutex.WaitOne(0) }
    catch [Threading.AbandonedMutexException] { $locked = $true }
    if (-not $locked) { throw '工具已经运行。' }
    $node = (Get-Command node.exe).Source
    $configure = -not ((Test-Path -LiteralPath $credentialFile) -and (Test-Path -LiteralPath $configFile))
    if (-not $configure -and -not $SetupOnly) {
        $configure = (Read-Host '按回车开始监听，输入 S 重新配置知识库和凭证') -eq 'S'
    }
    if ($configure) {
        Write-Host '请打开 https://ima.qq.com/agent-interface 获取凭证。'
        $clientId = (Read-Host 'Client ID')
        if (-not $clientId) { Write-Host '未输入 Client ID，配置已退出。'; return }
        $secret = Read-Host 'API Key（输入不会显示）' -AsSecureString
        $credential = [pscredential]::new($clientId.Trim(), $secret)
    }
    else {
        $credential = Import-Clixml -LiteralPath $credentialFile
    }
    $env:IMA_PDF_CLIENT_ID = $credential.UserName
    $env:IMA_PDF_API_KEY = $credential.GetNetworkCredential().Password.Trim()
    if ($configure) {
        & $node $engine --setup
        if ($LASTEXITCODE -ne 0) { throw '配置未完成。请根据上方提示处理后重新打开工具。' }
        $credential | Export-Clixml -LiteralPath $credentialFile
        Write-Host 'ima 凭证与知识库已配置。'
    }
    if ($SetupOnly) { return }
    & $node $engine
    if ($LASTEXITCODE -ne 0) { throw '监听已停止。' }
}
finally {
    Remove-Item Env:IMA_PDF_CLIENT_ID, Env:IMA_PDF_API_KEY -ErrorAction SilentlyContinue
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
