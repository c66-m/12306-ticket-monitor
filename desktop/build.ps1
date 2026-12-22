param(
    [switch]$Clean,
    [switch]$SkipInstall,
    [ValidateSet("auto", "default", "sjtug")]
    [string]$CargoRegistry = "auto"
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$src = Join-Path $PSScriptRoot "src-tauri"
$target = Join-Path $src "target"
$outputExe = Join-Path $root "12306-ticket-monitor.exe"
$builtExe = Join-Path $target "release\ticket-monitor-desktop.exe"

$cargoArgs = @("build", "--release", "--manifest-path", (Join-Path $src "Cargo.toml"))
if ($CargoRegistry -eq "sjtug") {
    $cargoArgs += @(
        "--config", 'source.crates-io.replace-with="sjtug"',
        "--config", 'source.sjtug.registry="sparse+https://mirrors.sjtug.sjtu.edu.cn/crates.io-index/"'
    )
}
& cargo @cargoArgs
if ($LASTEXITCODE -ne 0 -and $CargoRegistry -eq "auto") {
    Write-Warning "Default Cargo registry failed; retrying with the SJTUG mirror."
    $cargoArgs += @(
        "--config", 'source.crates-io.replace-with="sjtug"',
        "--config", 'source.sjtug.registry="sparse+https://mirrors.sjtug.sjtu.edu.cn/crates.io-index/"'
    )
    & cargo @cargoArgs
}
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

if ($SkipInstall) {
    $exe = Get-Item -LiteralPath $builtExe
    Write-Output ("Built {0} ({1:N2} MiB); root install skipped" -f $exe.FullName, ($exe.Length / 1MB))
} else {
    Copy-Item -LiteralPath $builtExe -Destination $outputExe -Force
    $exe = Get-Item -LiteralPath $outputExe
    Write-Output ("Built {0} ({1:N2} MiB)" -f $exe.FullName, ($exe.Length / 1MB))
}

if ($Clean) {
    $resolvedSrc = [System.IO.Path]::GetFullPath($src)
    $resolvedTarget = [System.IO.Path]::GetFullPath($target)
    if ($resolvedTarget.StartsWith($resolvedSrc, [System.StringComparison]::OrdinalIgnoreCase) -and
        (Split-Path -Leaf $resolvedTarget) -eq "target") {
        Remove-Item -LiteralPath $resolvedTarget -Recurse -Force
    } else {
        throw "Refusing to clean an unexpected path: $resolvedTarget"
    }
}

