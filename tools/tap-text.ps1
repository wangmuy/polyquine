# Tap an on-screen element by its visible text, via uiautomator.
#
# Used to drive the scripted-UI verification: there is no other way to exercise
# a ListView row from outside the app.
#
# Usage:  pwsh -File tools/tap-text.ps1 -Text "hummerapps" [-Index 0]

param(
    [Parameter(Mandatory = $true)][string]$Text,
    [int]$Index = 0
)

& adb shell "uiautomator dump /sdcard/tap.xml" 2>&1 | Out-Null
& adb pull /sdcard/tap.xml "$env:TEMP\tap.xml" 2>&1 | Out-Null
if (-not (Test-Path "$env:TEMP\tap.xml")) { throw "uiautomator dump failed" }

[xml]$x = Get-Content "$env:TEMP\tap.xml"
$nodes = @($x.SelectNodes("//*[@text!='']") | Where-Object { $_.text -like "*$Text*" })
if ($nodes.Count -le $Index) {
    Write-Host "no node matching '$Text' (found $($nodes.Count))"
    $x.SelectNodes("//*[@text!='']") | ForEach-Object { "  [$($_.class)] '$($_.text)'" } | Select-Object -First 25
    exit 1
}

$n = $nodes[$Index]
$m = [regex]::Match($n.bounds, '\[(\d+),(\d+)\]\[(\d+),(\d+)\]')
if (-not $m.Success) { throw "cannot parse bounds '$($n.bounds)'" }
$cx = [int](([int]$m.Groups[1].Value + [int]$m.Groups[3].Value) / 2)
$cy = [int](([int]$m.Groups[2].Value + [int]$m.Groups[4].Value) / 2)

Write-Host "tapping '$($n.text)' at ($cx,$cy)"
& adb shell "input tap $cx $cy" 2>&1 | Out-Null
