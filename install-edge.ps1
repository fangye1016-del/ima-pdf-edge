$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$node = Get-Command node.exe -ErrorAction SilentlyContinue
if (!$node) { throw '请先从 https://nodejs.org/ 安装 Node.js LTS，再重新打开安装工具。' }
$pathFile = Join-Path $root 'download-folder.txt'
if (Test-Path -LiteralPath $pathFile -PathType Leaf) {
    $default = (Get-Content -LiteralPath $pathFile -Raw -Encoding UTF8).Trim()
} else {
    $default = Join-Path $root '下载文件'
}
$download = (Read-Host "PDF 保存目录，回车用默认目录 [$default]").Trim().Trim('"')
if (!$download) { $download = $default }
if ($download -notmatch '^[A-Za-z]:[\\/]') { throw '请输入带盘符的绝对路径，例如 D:\论文下载。' }
$download = [IO.Path]::GetFullPath($download)
[IO.Directory]::CreateDirectory($download) | Out-Null
[IO.File]::WriteAllText($pathFile, $download, [Text.UTF8Encoding]::new($false))
& (Join-Path $root 'start.ps1') -SetupOnly
if (!(Test-Path -LiteralPath (Join-Path $root 'ima凭证.xml')) -or
    !(Test-Path -LiteralPath (Join-Path $root '配置.json'))) {
    throw 'ima 配置尚未完成，请重新打开安装工具。'
}
& (Join-Path $root 'connect-edge.ps1')
Write-Host ('请在 Edge 的 edge://extensions 中启用开发人员模式，然后加载解压缩的扩展：' + (Join-Path $root 'edge-extension'))
