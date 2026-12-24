# Builds and installs Limit Pause: the window, the mod for all Claude Code chats and a desktop shortcut.
# Run it again to update. Settings and history are kept.
param(
    [string]$ClaudeHome = $(if ($env:CLAUDE_CONFIG_DIR) { $env:CLAUDE_CONFIG_DIR } else { Join-Path $env:USERPROFILE '.claude' }),
    [string]$ShortcutFolder = [Environment]::GetFolderPath('Desktop'),
    [ValidateSet('en', 'ru', '')][string]$Language = ''
)
$ErrorActionPreference = 'Stop'
$src = Join-Path $PSScriptRoot 'src'
$app = Join-Path $ClaudeHome 'limit-pause'
$mod = Join-Path $ClaudeHome 'skills\limit-pause'
$exe = Join-Path $app 'LimitPause.exe'

$node = (Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if (-not $node) { throw 'Node.js was not found. Install it from https://nodejs.org and run this script again.' }
if ([int](& $node -p 'process.versions.node.split(String.fromCharCode(46))[0]') -lt 18) { throw 'Node.js 18 or newer is needed.' }
$net = "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319"
if (-not (Test-Path "$net\csc.exe")) { throw "The C# compiler that comes with Windows was not found in $net." }

# The window
New-Item -ItemType Directory -Force $app, (Join-Path $app 'waiting') | Out-Null
$build = Join-Path ([IO.Path]::GetTempPath()) ("limit-pause-" + [guid]::NewGuid().ToString('N') + '.exe')
& "$net\csc.exe" /nologo /target:winexe /optimize+ /codepage:65001 "/out:$build" "/win32icon:$src\icon.ico" "/win32manifest:$src\app.manifest" `
    "/resource:$src\panel.xaml,panel.xaml" "/resource:$src\limit.xaml,limit.xaml" `
    "/r:$net\WPF\PresentationFramework.dll" "/r:$net\WPF\PresentationCore.dll" "/r:$net\WPF\WindowsBase.dll" "/r:$net\WPF\UIAutomationTypes.dll" `
    "/r:$net\System.Xaml.dll" "/r:$net\System.Web.Extensions.dll" "$src\Panel.cs"
if ($LASTEXITCODE -ne 0) { throw 'The window did not compile.' }
try { Copy-Item $build $exe -Force } catch { throw "Close the Limit Pause window and run this script again. ($($_.Exception.Message))" } finally { Remove-Item $build -Force -Confirm:$false }

foreach ($f in 'policy.mjs', 'usage.mjs', 'share.mjs', 'view.mjs', 'collect.mjs', 'guard.mjs', 'settings.mjs') { Copy-Item (Join-Path $src $f) $app -Force }
$utf8 = New-Object Text.UTF8Encoding $false
[IO.File]::WriteAllText((Join-Path $app 'node.txt'), $node, $utf8)
$config = Join-Path $app 'config.json'
$settings = if (Test-Path $config) { Get-Content $config -Raw -Encoding utf8 | ConvertFrom-Json } else {
    '{"on":false,"five_hour":{"on":true,"limit":80},"seven_day":{"on":true,"limit":95},"seven_day_fable":{"on":true,"limit":95}}' | ConvertFrom-Json
}
if (-not $Language) { $Language = $settings.lang }
if (-not $Language) { $Language = if ('ru' -in (Get-UICulture).TwoLetterISOLanguageName, (Get-Culture).TwoLetterISOLanguageName) { 'ru' } else { 'en' } }
$settings | Add-Member lang $Language -Force
[IO.File]::WriteAllText($config, ($settings | ConvertTo-Json -Compress), $utf8)

# The mod. Claude Code loads it by itself in every new chat.
$born = if (Test-Path $mod) { (Get-Item $mod).CreationTime } else { Get-Date }
foreach ($d in '.claude-plugin', 'hooks', 'types') {
    New-Item -ItemType Directory -Force (Join-Path $mod $d) | Out-Null
    Copy-Item (Join-Path $src "mod\$d\*") (Join-Path $mod $d) -Force
}
Copy-Item (Join-Path $src 'policy.mjs') (Join-Path $mod 'hooks') -Force

# Chats that are open right now cannot load the mod, but they do notice new hooks in settings.json.
# The guard hook covers them until they are closed, then the window removes it.
$open = @(Get-Process claude -ErrorAction SilentlyContinue | Where-Object { $_.Path -match 'claude-code|\\\.local\\|\\npm\\' -and $_.StartTime -lt $born })
if ($open) {
    & $node (Join-Path $app 'settings.mjs') add (Join-Path $ClaudeHome 'settings.json') (Join-Path $app 'guard.mjs') (Join-Path $app 'settings.backup.json')
    if ($LASTEXITCODE -eq 0) { [IO.File]::WriteAllText((Join-Path $app 'guard.on'), '', $utf8) } else { Write-Warning 'settings.json could not be changed. Type /reload-plugins in open chats to cover them.' }
}

# The shortcut
$name = if ($Language -eq 'ru') { 'Пауза Claude' } else { 'Limit Pause' }
$link = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $ShortcutFolder "$name.lnk"))
$link.TargetPath = $exe
$link.WorkingDirectory = $app
$link.IconLocation = "$exe,0"
$link.Description = 'Claude Code usage limits: pause chats and see what this PC spends'
$link.Save()

Write-Host "Window:   $exe"
Write-Host "Mod:      $mod"
Write-Host "Shortcut: $($link.FullName)"
Write-Host ''
if ($open) { Write-Host "Open chats are covered by a temporary hook in $(Join-Path $ClaudeHome 'settings.json')." }
Write-Host 'Open one new chat, or type /reload-plugins in an open one: at least one chat with the mod has to report the percentages.'
