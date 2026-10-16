# Type into the TUI one character at a time and wait for each to round-trip.
#
# The previous version sent the whole string with a single `input text`, which
# raced the WebView's keystroke batching: logcat showed TUIIN messages arriving
# scrambled ("userrepro" landed as "us", "err", "epr"), so the command that
# actually reached the shell was garbage. Since the goal is to reproduce what a
# human types, send it at human speed and confirm each character.

param(
    [Parameter(Mandatory = $true)][string]$Command,
    [int]$PerCharMs = 90,
    [int]$SettleMs = 700
)

# `input text` cannot send a space; %s is the escape.
foreach ($ch in $Command.ToCharArray()) {
    $s = if ($ch -eq ' ') { '%s' } else { [string]$ch }
    & adb shell "input text '$s'" 2>&1 | Out-Null
    Start-Sleep -Milliseconds $PerCharMs
}
Start-Sleep -Milliseconds $SettleMs
& adb shell "input keyevent 66" 2>&1 | Out-Null
Start-Sleep -Milliseconds 400
Write-Host "typed: $Command"
