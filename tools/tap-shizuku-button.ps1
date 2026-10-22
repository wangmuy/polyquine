# Tap a button in the shizuku app by matching its (uiautomator-normalised) text.
#
# `uiautomator dump` upper-cases button text, and its XML cannot be assumed to parse via
# XPath here (the `text` attribute of our buttons contains `&` and quote characters), so
# this matches on a regex over `class="android.widget.Button"` nodes instead.
#
# Usage: .\tap-shizuku-button.ps1 -Match "SELF-CHECK"
param(
    [Parameter(Mandatory = $true)][string]$Match,
    [string]$App = "io.github.wangmuy.dshhumerlauncher",
    [int]$TimeoutSec = 20
)

$deadline = (Get-Date).AddSeconds($TimeoutSec)
while ((Get-Date) -lt $deadline) {
    adb shell "uiautomator dump /sdcard/s.xml" 2>&1 | Out-Null
    adb pull /sdcard/s.xml "$env:TEMP\s.xml" 2>&1 | Out-Null
    $raw = ""
    try { $raw = Get-Content "$env:TEMP\s.xml" -Raw } catch { Start-Sleep -Seconds 1; continue }

    $nodes = [regex]::Matches($raw, '<node[^>]*class="android\.widget\.Button"[^>]*>')
    foreach ($n in $nodes) {
        $text = [regex]::Match($n.Value, 'text="([^"]*)"').Groups[1].Value
        # uiautomator writes XML-escaped text, so `CHECK & AUTHORIZE` arrives as
        # `CHECK &amp; AUTHORIZE`. Decode before matching, or the button is never found.
        $text = $text -replace '&amp;', '&' -replace '&lt;', '<' -replace '&gt;', '>' -replace '&quot;', '"' -replace '&apos;', "'"
        if ($text -notmatch $Match) { continue }

        $bounds = [regex]::Match($n.Value, 'bounds="([^"]*)"').Groups[1].Value
        $nums = [regex]::Matches($bounds, '\d+') | ForEach-Object { [int]$_.Value }
        if ($nums.Count -lt 4) { continue }

        $cx = [int](($nums[0] + $nums[2]) / 2)
        $cy = [int](($nums[1] + $nums[3]) / 2)
        Write-Host "  tapping '$text' at ($cx,$cy)"
        adb shell "input tap $cx $cy" 2>&1 | Out-Null
        exit 0
    }
    Start-Sleep -Seconds 1
}
Write-Host "  no button matching '$Match' found in ${TimeoutSec}s"
exit 1
