# Removes Limit Pause. Settings and history stay unless you add -All.
param(
    [string]$ClaudeHome = $(if ($env:CLAUDE_CONFIG_DIR) { $env:CLAUDE_CONFIG_DIR } else { Join-Path $env:USERPROFILE '.claude' }),
    [string]$ShortcutFolder = [Environment]::GetFolderPath('Desktop'),
    [switch]$All
)
$ErrorActionPreference = 'Stop'
$app = Join-Path $ClaudeHome 'limit-pause'
$mod = Join-Path $ClaudeHome 'skills\limit-pause'
$exe = Join-Path $app 'LimitPause.exe'

Get-Process LimitPause -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe } | ForEach-Object { $_.CloseMainWindow() | Out-Null; $_.WaitForExit(5000) | Out-Null }
$node = (Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if ($node -and (Test-Path "$app\settings.mjs")) { & $node "$app\settings.mjs" remove (Join-Path $ClaudeHome 'settings.json') "$app\guard.mjs" }
if (Test-Path "$mod\.claude-plugin\plugin.json") { Remove-Item -LiteralPath $mod -Recurse -Force -Confirm:$false }
foreach ($name in 'Limit Pause', 'Пауза Claude') {
    $link = Join-Path $ShortcutFolder "$name.lnk"
    if (Test-Path $link) { Remove-Item -LiteralPath $link -Force -Confirm:$false }
}
if ($All) {
    if (Test-Path "$app\collect.mjs") { Remove-Item -LiteralPath $app -Recurse -Force -Confirm:$false }
    'Limit Pause is removed together with its settings and history.'
} else {
    foreach ($f in 'LimitPause.exe', 'policy.mjs', 'usage.mjs', 'share.mjs', 'view.mjs', 'collect.mjs', 'guard.mjs', 'settings.mjs', 'guard.on', 'node.txt', 'wanted', 'shown.json', 'chats', 'waiting') {
        if (Test-Path "$app\$f") { Remove-Item -LiteralPath "$app\$f" -Recurse -Force -Confirm:$false }
    }
    "Limit Pause is removed. Settings and history are still in $app"
}
'Restart Claude, or type /reload-plugins in open chats, to unload the mod there.'
