param([Parameter(Mandatory=$true)][string]$Destination)
$ErrorActionPreference = 'Stop'
$packageRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$destinationRoot = [IO.Path]::GetFullPath($Destination)
if ($destinationRoot.StartsWith($packageRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { throw '发布目录必须位于源码目录之外，避免归档进入源码。' }
$releaseName = 'Codex-Memory-' + (Get-Date -Format 'yyyyMMdd-HHmmss')
$staging = Join-Path $destinationRoot $releaseName
$zipPath = $staging + '.zip'
if ((Test-Path -LiteralPath $staging) -or (Test-Path -LiteralPath $zipPath)) { throw '同名发布目录已存在，请稍后重试或选择其他位置。' }
New-Item -ItemType Directory -Path $staging -Force | Out-Null
foreach ($name in @('.claude-plugin','scripts','licenses','package.json','.gitignore','README.md','LICENSE','NOTICE.md','词典-来源.txt')) {
    Copy-Item -LiteralPath (Join-Path $packageRoot $name) -Destination (Join-Path $staging $name) -Recurse
}
$pluginRelative = 'plugins/global-memory'
$pluginStaging = Join-Path $staging $pluginRelative
New-Item -ItemType Directory -Path $pluginStaging -Force | Out-Null
foreach ($name in @('.codex-plugin','hooks','licenses','.mcp.json','LICENSE','NOTICE.md')) {
    Copy-Item -LiteralPath (Join-Path $packageRoot ($pluginRelative + '/' + $name)) -Destination (Join-Path $pluginStaging $name) -Recurse
}
# Never ship machine-specific paths from an installed checkout.
$mcpPath = Join-Path $pluginStaging '.mcp.json'
$mcp = Get-Content -LiteralPath $mcpPath -Raw | ConvertFrom-Json
$mcp.mcpServers.global_memory.command = 'node'
$mcp.mcpServers.global_memory.args = @('${PLUGIN_ROOT}/runtime/server.mjs')
[IO.File]::WriteAllText($mcpPath, ($mcp | ConvertTo-Json -Depth 10) + [Environment]::NewLine, (New-Object Text.UTF8Encoding($false)))
New-Item -ItemType Directory -Path (Join-Path $pluginStaging 'runtime') -Force | Out-Null
foreach ($name in @('core.mjs','source.mjs','store.mjs','server.mjs','hook.mjs','cli.mjs','extraction.mjs','history.mjs','discovery.mjs','词典.txt','词频.txt')) {
    Copy-Item -LiteralPath (Join-Path $packageRoot ($pluginRelative + '/runtime/' + $name)) -Destination (Join-Path $pluginStaging ('runtime/' + $name))
}
New-Item -ItemType Directory -Path (Join-Path $staging 'test') -Force | Out-Null
Get-ChildItem -LiteralPath (Join-Path $packageRoot 'test') -Filter '*.test.mjs' -File | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $staging 'test') }
Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::CreateFromDirectory($staging, $zipPath, [IO.Compression.CompressionLevel]::Optimal, $true)
Get-FileHash -LiteralPath $zipPath -Algorithm SHA256 | Select-Object Path, Hash
