<#
.SYNOPSIS
    Regenerate hummerapp-src/cordis/cordis.bundle.js from a cordis checkout.

.DESCRIPTION
    Produces a single-file ES2020 IIFE build of the cordis core package, used on device by
    DependencyResolver. The result is committed so ordinary builds do not need Node or esbuild;
    running this script is therefore an explicit, reviewable act rather than part of the build.

    The scratch directory is created next to this script and removed afterwards. Only
    cordis.bundle.js is kept.

.PARAMETER CordisRoot
    Path to a cordis checkout (the repository containing packages/core).

.PARAMETER KeepScratch
    Keep the scratch directory for inspection instead of deleting it.

.EXAMPLE
    pwsh -File hummerapp-src/cordis/build-cordis-bundle.ps1 -CordisRoot E:\project\ai\cordis
#>
param(
    [Parameter(Mandatory = $true)][string]$CordisRoot,
    [switch]$KeepScratch
)

$ErrorActionPreference = 'Stop'

$coreSrc = Join-Path $CordisRoot 'packages\core\src'
$corePkg = Join-Path $CordisRoot 'packages\core\package.json'
if (-not (Test-Path $coreSrc)) { throw "not a cordis checkout: $coreSrc is missing" }
if (-not (Test-Path $corePkg)) { throw "not a cordis checkout: $corePkg is missing" }

$outFile = Join-Path $PSScriptRoot 'cordis.bundle.js'
$scratch = Join-Path $PSScriptRoot '.build-scratch'

$version = (Get-Content $corePkg -Raw | ConvertFrom-Json).version
Write-Host "cordis core version: $version"

$commit = (& git -C $CordisRoot rev-parse HEAD 2>$null)
if ($commit) {
    Write-Host "cordis commit:       $commit"
    $subject = (& git -C $CordisRoot log -1 --format=%s 2>$null)
    Write-Host "cordis subject:      $subject"
    Write-Host ''
    Write-Host 'Remember to update the pinned-commit table in README.md if it changed.'
    Write-Host ''
}

# The scratch directory is disposable; a stale one would let an old node_modules answer for a new
# run, which is exactly the kind of thing that produces a bundle nobody can reproduce.
if (Test-Path $scratch) { Remove-Item $scratch -Recurse -Force }
New-Item -ItemType Directory -Force -Path $scratch | Out-Null

Write-Host 'copying cordis core sources...'
New-Item -ItemType Directory -Force -Path (Join-Path $scratch 'src') | Out-Null
Copy-Item (Join-Path $coreSrc '*.ts') (Join-Path $scratch 'src') -Force

# cordis core's two runtime dependencies, plus the bundler. Nothing else is needed: the core package
# uses no Node built-ins (see README), which is why this works at all on QuickJS.
@'
{
  "name": "cordis-bundle-build",
  "private": true,
  "type": "module"
}
'@ | Out-File (Join-Path $scratch 'package.json') -Encoding utf8

Write-Host 'installing esbuild + cordis runtime deps...'
Push-Location $scratch
try {
    & npm install --no-audit --no-fund --loglevel=error esbuild 'cosmokit@^1.8.1' '@standard-schema/spec@^1.1.0' 2>&1 |
        Select-Object -Last 3
    if ($LASTEXITCODE -ne 0) { throw "npm install failed (exit $LASTEXITCODE)" }

    $esbuild = Join-Path $scratch 'node_modules\.bin\esbuild.cmd'
    if (-not (Test-Path $esbuild)) { throw "esbuild binary missing at $esbuild" }

    Write-Host 'bundling to ES2020 IIFE...'
    & $esbuild (Join-Path $scratch 'src\index.ts') `
        --bundle `
        --format=iife `
        --global-name=__cordis `
        --target=es2020 `
        --platform=neutral `
        --outfile=$outFile 2>&1 | Select-Object -Last 5
    if ($LASTEXITCODE -ne 0) { throw "esbuild failed (exit $LASTEXITCODE)" }
}
finally {
    Pop-Location
    if (-not $KeepScratch) { Remove-Item $scratch -Recurse -Force -ErrorAction SilentlyContinue }
}

if (-not (Test-Path $outFile)) { throw "bundle was not produced at $outFile" }

$size = (Get-Item $outFile).Length
Write-Host ''
Write-Host "wrote $outFile ($([math]::Round($size / 1KB, 1)) KB)"

# Two cheap invariants. Both have failed before in this project's history: an ESM bundle cannot be
# evaluated by NAPIContext (no module loader), and a bundle that lost the ES2020 target would have
# been down-levelled, which cannot work because cordis needs Proxy.
$content = Get-Content $outFile -Raw
if ($content -match '(?m)^\s*(import|export)\s') {
    throw 'bundle still contains import/export statements; NAPIContext has no module loader'
}
if ($content -notmatch '__cordis') {
    throw 'bundle does not expose the __cordis global; check --global-name'
}
if ($content -notmatch '\bProxy\b') {
    throw 'bundle has no Proxy reference; it was probably down-levelled below ES2020, which breaks cordis'
}

Write-Host 'bundle checks passed (IIFE, __cordis global, Proxy preserved)'
Write-Host ''
Write-Host 'Next: rebuild the app so syncCordisAssets copies it into assets/, then run the'
Write-Host 'instrumented tests to confirm it still evaluates on device.'
