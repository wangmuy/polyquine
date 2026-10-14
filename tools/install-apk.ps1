# Install an APK on this vivo handset, auto-accepting its "unknown source" dialog.
#
# vivo shows PackageInterceptActivity with a risk-acknowledgement checkbox and a
# "继续安装" button. `adb install` alone reports INSTALL_FAILED_ABORTED because
# nothing taps them. This wrapper runs the install in the background and drives
# the dialog.
#
# Usage:  pwsh -File install-apk.ps1 -Apk <path> [-TimeoutSec 240]

param(
    [Parameter(Mandatory = $true)][string]$Apk,
    [int]$TimeoutSec = 240
)

if (-not (Test-Path -LiteralPath $Apk)) { throw "APK not found: $Apk" }

Write-Host "installing $Apk"
$job = Start-Job -ScriptBlock {
    param($a)
    & adb install -r -t $a 2>&1
} -ArgumentList $Apk

$deadline = (Get-Date).AddSeconds($TimeoutSec)
$accepted = $false
while ((Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 3

    # Has the install already finished?
    if ($job.State -ne 'Running') { break }

    # Is the confirmation dialog up?
    $focus = (& adb shell "dumpsys window | grep -E 'mCurrentFocus'" 2>&1) -join ' '
    if ($focus -notmatch 'packageinstaller') { continue }

    & adb shell "uiautomator dump /sdcard/dlg.xml" 2>&1 | Out-Null
    & adb pull /sdcard/dlg.xml "$env:TEMP\dlg.xml" 2>&1 | Out-Null
    if (-not (Test-Path "$env:TEMP\dlg.xml")) { continue }

    [xml]$x = Get-Content "$env:TEMP\dlg.xml"
    $nodes = $x.SelectNodes("//*[@text!='']")

    # Tick the acknowledgement checkbox (if present and unticked), then confirm.
    $cb = $nodes | Where-Object { $_.class -eq 'android.widget.CheckBox' } | Select-Object -First 1
    if ($cb) {
        $m = [regex]::Match($cb.bounds, '\[(\d+),(\d+)\]\[(\d+),(\d+)\]')
        if ($m.Success) {
            $cx = [int](([int]$m.Groups[1].Value + [int]$m.Groups[3].Value) / 2)
            $cy = [int](([int]$m.Groups[2].Value + [int]$m.Groups[4].Value) / 2)
            & adb shell "input tap $cx $cy" 2>&1 | Out-Null
            Start-Sleep -Seconds 1
        }
    }

    $go = $nodes | Where-Object { $_.text -match '继续安装|安装|确定|继续' } | Select-Object -First 1
    if ($go) {
        $m = [regex]::Match($go.bounds, '\[(\d+),(\d+)\]\[(\d+),(\d+)\]')
        if ($m.Success) {
            $cx = [int](([int]$m.Groups[1].Value + [int]$m.Groups[3].Value) / 2)
            $cy = [int](([int]$m.Groups[2].Value + [int]$m.Groups[4].Value) / 2)
            Write-Host "  tapping '$($go.text)' at ($cx,$cy)"
            & adb shell "input tap $cx $cy" 2>&1 | Out-Null
            $accepted = $true
        }
    }
}

$out = Receive-Job -Job $job -Wait 2>&1
Remove-Job -Job $job -Force
$out | ForEach-Object { Write-Host "  $_" }

$ok = ($out -join ' ') -match 'Success'
Write-Host ($(if ($ok) { "INSTALL OK" } else { "INSTALL FAILED" }) + " (dialog accepted: $accepted)")
if (-not $ok) { exit 1 }
