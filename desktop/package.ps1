param(
    [string]$OutputDirectory = "",
    [string]$ShellExe = "",
    [switch]$SkipDesktopBuild
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
if (-not $OutputDirectory) {
    $OutputDirectory = Join-Path $root "release\12306-ticket-monitor"
}
$output = [System.IO.Path]::GetFullPath($OutputDirectory).TrimEnd('\')
$rootFull = [System.IO.Path]::GetFullPath($root).TrimEnd('\')
$driveRoot = [System.IO.Path]::GetPathRoot($output).TrimEnd('\')
if ($output -eq $rootFull -or $output -eq $driveRoot) {
    throw "Refusing to package into the project root or a drive root: $output"
}

if (-not $SkipDesktopBuild) {
    & (Join-Path $PSScriptRoot "build.ps1")
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

if ($ShellExe) {
    $shellExe = [System.IO.Path]::GetFullPath($ShellExe)
} else {
    $shellExe = Join-Path $root "12306-ticket-monitor.exe"
}
if (-not (Test-Path -LiteralPath $shellExe -PathType Leaf)) {
    throw "Desktop shell not found: $shellExe. Run desktop\build.ps1 first."
}
$python = Get-Command python -ErrorAction Stop
& $python.Source -m PyInstaller --version | Out-Null
if ($LASTEXITCODE -ne 0) {
    throw "PyInstaller is required for the portable package: python -m pip install pyinstaller"
}

$staging = Join-Path $env:TEMP ("t12306-package-" + [guid]::NewGuid().ToString("N"))
$dist = Join-Path $staging "dist"
$work = Join-Path $staging "build"
$spec = Join-Path $staging "spec"
New-Item -ItemType Directory -Force -Path $spec | Out-Null

$stationFiles = @(
    "station_index.json",
    "station_kind.json",
    "station_name.json",
    "stations_db.json"
)
$pyArgs = @(
    "-m", "PyInstaller",
    "--noconfirm", "--clean", "--onedir", "--name", "api",
    "--distpath", $dist, "--workpath", $work, "--specpath", $spec
)
foreach ($name in $stationFiles) {
    $source = Join-Path $root "data\$name"
    if (-not (Test-Path -LiteralPath $source)) {
        throw "Required station data is missing: $source"
    }
    $pyArgs += @("--add-data", "$source;data")
}
$pyArgs += (Join-Path $root "api.py")
& $python.Source @pyArgs
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$builtBackend = Join-Path $dist "api"
if (-not (Test-Path -LiteralPath (Join-Path $builtBackend "api.exe"))) {
    throw "PyInstaller did not produce backend\api.exe"
}

if (Test-Path -LiteralPath $output) {
    $parent = Split-Path -Parent $output
    if ([System.IO.Path]::GetFullPath($parent).TrimEnd('\') -eq $driveRoot) {
        throw "Refusing to replace a top-level output directory: $output"
    }
    Remove-Item -LiteralPath $output -Recurse -Force
}
New-Item -ItemType Directory -Force -Path $output | Out-Null
Copy-Item -LiteralPath $shellExe -Destination (Join-Path $output "12306-ticket-monitor.exe")
Copy-Item -LiteralPath $builtBackend -Destination (Join-Path $output "backend") -Recurse

@'
12306 车票监控便携版

直接双击 12306-ticket-monitor.exe 启动，不会弹出命令窗口。
界面、Python 后端与 Playwright 运行依赖均已包含在本目录，不需要另装 Python。
系统要求：Windows 10/11 x64，并已安装 Microsoft Edge WebView2 Runtime。
浏览器下单仍使用本机 Microsoft Edge；真实登录与下单由用户自己完成。
用户数据默认保存在 %APPDATA%\12306-ticket-monitor\backend，可在设置页迁移。
'@ | Set-Content -LiteralPath (Join-Path $output "README.txt") -Encoding UTF8

$size = (Get-ChildItem -LiteralPath $output -Recurse -File -Force |
    Measure-Object Length -Sum).Sum
try {
    Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue
} catch {
    Write-Warning "Could not remove temporary build directory: $staging"
}
Write-Output ("Portable package: {0} ({1:N2} MiB)" -f $output, ($size / 1MB))
