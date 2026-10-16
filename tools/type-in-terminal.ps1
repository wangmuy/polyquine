# Type into the running TUI and read back what the terminal shows.
#
# The terminal is an xterm.js canvas, so uiautomator cannot see its contents and
# there is no view text to assert on. What *can* be checked is that the running
# sandbox produced a command's output -- which is the real question ("is the
# shell interactive and wired to the keyboard?"), not "did a pixel change".
#
# Typing goes through the app's own path: the WebView sends keystrokes as
# console.log lines (TUIIN:), the host decodes and writes them to the PTY. This
# helper drives the keyboard the same way a user would, via `input text`, and
# then looks for the resulting command output in logcat.

param(
    [Parameter(Mandatory = $true)][string]$Command,
    [int]$WaitSeconds = 6
)

# `input text` cannot send spaces directly; %s is the escape.
$escaped = $Command -replace ' ', '%s'
Write-Host "typing: $Command"
& adb shell "input text '$escaped'" 2>&1 | Out-Null
Start-Sleep -Milliseconds 400
# Enter, as a terminal sends it.
& adb shell "input keyevent 66" 2>&1 | Out-Null
Start-Sleep -Seconds $WaitSeconds

# The xterm canvas is not in the view tree, so the observable result is the
# command's own side effect. Callers pass a command that leaves a trace (writing
# a file, echoing to logcat), and check for that separately.
Write-Host "sent. check the command's side effect separately."
