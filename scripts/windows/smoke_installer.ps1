# End-to-end smoke test of a built Windows installer, on a real Windows machine:
#
#   install silently -> start the app -> /api/health -> one real /api/run
#   -> a native WebView2 window loads the app -> shut down -> uninstall
#   silently -> nothing left behind
#
# Run by the `windows-desktop` job (test.yml) on every packaging PR and by
# `build-windows-release` (release.yml) before anything is published. It is the
# only place the installer, the launcher and the packaged supervisor are
# executed for real: nothing here can be run on the Linux dev machines.
#
#   pwsh scripts\windows\smoke_installer.ps1 [-Installer dist\FusedRenderPy-X-setup.exe]
#
# The names below are the installer's identity (scripts\windows\installer.iss,
# scripts\windows\generate_installer_registry.py); tests/test_windows_installer.py
# keeps the three in agreement.
[CmdletBinding()]
param(
    [string]$Installer = "",
    # Leave the app installed (for poking at a failure by hand).
    [switch]$KeepInstalled
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$ExeName = "FusedRenderPy.exe"
$ProgIdPrefix = "FusedRenderPy.Desktop"
$ContextMenuKey = "FusedRenderPyDesktop"
$AppDir = Join-Path $env:LOCALAPPDATA "Programs\FusedRenderPy"
$Payload = Join-Path $AppDir "payload"
$Launcher = Join-Path $Payload $ExeName
$StartShortcut = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\Fused Render.lnk"
$UninstallKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\{9F1D3C2A-6B4E-4A8F-9C3D-2E7B5A1F8D6C}_is1"
$Classes = "HKCU:\Software\Classes"
$RunKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
# A shipped build serves on its base port, or the next free one of ten
# (supervisor/core.py `_available_port`).
$Ports = 1777..1787
$Temp = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { $env:TEMP }
$Work = Join-Path $Temp "fused-render-installer-smoke"

function Step([string]$Message) {
    Write-Host ""
    Write-Host "=== $Message ==="
}

function Assert([bool]$Condition, [string]$Message) {
    if (-not $Condition) {
        throw "SMOKE FAILED: $Message"
    }
    Write-Host "ok: $Message"
}

function Run-Setup([string]$Exe, [string[]]$Arguments, [string]$What) {
    $process = Start-Process -FilePath $Exe -ArgumentList $Arguments -Wait -PassThru
    if ($process.ExitCode -ne 0) {
        throw "SMOKE FAILED: $What exited with code $($process.ExitCode)"
    }
    Write-Host "ok: $What exited 0"
}

function Find-Server() {
    foreach ($port in $Ports) {
        try {
            $health = Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/health" -TimeoutSec 3
            if ($health.version) {
                return @{ Port = $port; Health = $health }
            }
        } catch {
        }
    }
    return $null
}

function Show-Logs() {
    Write-Host ""
    Write-Host "=== logs ==="
    $candidates = @(
        (Join-Path $Work "install.log"),
        (Join-Path $Work "uninstall.log"),
        (Join-Path $env:USERPROFILE ".fused-render\logs\supervisor.log"),
        (Join-Path $env:USERPROFILE ".fused-render\logs\server-console.log"),
        (Join-Path $env:USERPROFILE ".fused-render\logs\window-host.log")
    )
    $logs = Join-Path $env:USERPROFILE ".fused-render\logs"
    if (Test-Path -LiteralPath $logs) {
        Get-ChildItem -LiteralPath $logs -File | ForEach-Object { $candidates += $_.FullName }
    }
    foreach ($log in ($candidates | Select-Object -Unique)) {
        if (Test-Path -LiteralPath $log) {
            Write-Host "--- $log (last 80 lines)"
            Get-Content -LiteralPath $log -Tail 80 -ErrorAction SilentlyContinue
        }
    }
}

if (-not $Installer) {
    $found = Get-ChildItem -Path (Join-Path $RepoRoot "dist") -Filter "FusedRenderPy-*-setup.exe" |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if (-not $found) {
        throw "no dist\FusedRenderPy-*-setup.exe: build it first (scripts\build_windows_installer.ps1)"
    }
    $Installer = $found.FullName
}
$Installer = (Resolve-Path -LiteralPath $Installer).Path
if ((Split-Path -Leaf $Installer) -notmatch '^FusedRenderPy-(.+)-setup\.exe$') {
    throw "unexpected installer name: $Installer"
}
$Version = $Matches[1]
New-Item -ItemType Directory -Force -Path $Work | Out-Null

$failed = $false
try {
    Step "Install $Version silently (per-user, no elevation)"
    Assert (-not (Test-Path -LiteralPath $AppDir)) "no previous install at $AppDir"
    # /NOWARM=1: skip the first-launch warm-up import; the launch below does it.
    Run-Setup $Installer @(
        "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", "/NOWARM=1",
        "/LOG=`"$(Join-Path $Work 'install.log')`""
    ) "Setup"

    Assert (Test-Path -LiteralPath $Launcher) "launcher installed at $Launcher"
    Assert (Test-Path -LiteralPath $StartShortcut) "Start menu shortcut at $StartShortcut"
    $target = (New-Object -ComObject WScript.Shell).CreateShortcut($StartShortcut).TargetPath
    Assert ($target -eq $Launcher) "the Start menu shortcut opens the launcher (got '$target')"
    Assert (Test-Path -LiteralPath (Join-Path $Payload "python\pythonw.exe")) "bundled pythonw.exe installed"
    Assert (Test-Path -LiteralPath (Join-Path $Payload "python\uv.exe")) "bundled uv.exe installed"
    Assert (Test-Path -LiteralPath (Join-Path $Payload "python\duckdb_extensions")) "DuckDB extensions installed"
    $stamp = (Get-Content -LiteralPath (Join-Path $Payload "payload.complete") -Raw).Trim()
    Assert ($stamp -eq $Version) "payload.complete says $Version (got '$stamp')"
    Assert (-not (Test-Path -LiteralPath (Join-Path $AppDir "next"))) "no next\ left behind"
    Assert (-not (Test-Path -LiteralPath (Join-Path $AppDir "previous"))) "no previous\ left behind"

    $uninstall = Get-ItemProperty -LiteralPath $UninstallKey
    Assert ($uninstall.DisplayVersion -eq $Version) "uninstall entry registered with version $Version"
    $protocol = (Get-ItemProperty -LiteralPath "$Classes\fused-render\shell\open\command").'(default)'
    Assert ($protocol -like "*$ExeName*%1*") "fused-render:// is routed to the launcher ($protocol)"
    $urlProtocol = Get-ItemProperty -LiteralPath "$Classes\fused-render" -Name "URL Protocol" -ErrorAction SilentlyContinue
    Assert ($null -ne $urlProtocol) "fused-render is marked as a URL protocol"
    $openWith = Get-ItemProperty -LiteralPath "$Classes\.py\OpenWithProgids" -Name "$ProgIdPrefix.py" -ErrorAction SilentlyContinue
    Assert ($null -ne $openWith) ".py offers FusedRender in Open with"
    Assert (Test-Path -LiteralPath "$Classes\$ProgIdPrefix.py\shell\open\command") "the .py ProgID has an open command"
    Assert (Test-Path -LiteralPath "$Classes\Applications\$ExeName\SupportedTypes") "Applications\$ExeName lists its types"
    Assert (Test-Path -LiteralPath "$Classes\*\shell\$ContextMenuKey\command") "the right-click entry is registered"

    Step "Start the app (no window: --startup) and wait for the server"
    Assert ($null -eq (Find-Server)) "nothing is serving on $($Ports[0])..$($Ports[-1]) before launch"
    Start-Process -FilePath $Launcher -ArgumentList "--startup" -WorkingDirectory $env:LOCALAPPDATA
    $server = $null
    $deadline = (Get-Date).AddSeconds(180)
    while ((Get-Date) -lt $deadline) {
        $server = Find-Server
        if ($server) { break }
        Start-Sleep -Seconds 2
    }
    Assert ($null -ne $server) "the packaged server answered /api/health within 180s"
    $port = $server.Port
    Assert ($server.Health.version -eq $Version) "/api/health reports version $Version (got '$($server.Health.version)')"
    Write-Host "serving on http://127.0.0.1:$port (pid $($server.Health.pid))"

    $owner = (Get-CimInstance Win32_Process -Filter "ProcessId = $($server.Health.pid)").ExecutablePath
    Assert ($owner -like "$Payload\python\*") "the server runs on the bundled interpreter ($owner)"

    Step "Run one script for real (/api/run)"
    $app = Join-Path $Work "fixture-app"
    New-Item -ItemType Directory -Force -Path $app | Out-Null
    Set-Content -LiteralPath (Join-Path $app "index.html") -Encoding Ascii -Value "<!doctype html><title>fixture</title><p>fixture</p>"
    # duckdb: proves the script ran with the bundled data stack, not a bare stdlib.
    Set-Content -LiteralPath (Join-Path $app "double.py") -Encoding Ascii -Value @(
        "import duckdb",
        "def main(n: int = 1) -> dict:",
        "    return {'double': duckdb.sql(f'select {int(n)} * 2').fetchone()[0]}"
    )
    $body = @{ py = "./double.py"; html = (Join-Path $app "index.html"); params = @{ n = "21" } } | ConvertTo-Json -Compress
    $reply = Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$port/api/run" `
        -ContentType "application/json" -Headers @{ "X-Fused" = "1" } -Body $body -TimeoutSec 180
    Write-Host ("/api/run -> " + ($reply | ConvertTo-Json -Compress -Depth 6))
    Assert ($reply.ok -eq $true) "/api/run succeeded"
    Assert ($reply.result.double -eq 42) "/api/run returned {double: 42}"

    Step "Open a native window (WebView2) through the app's own window host"
    # The supervisor started the host at launch; this asks it, over its named
    # pipe, to show Home and waits for WebView2 to finish loading it.
    $hostSmoke = Start-Process -FilePath (Join-Path $Payload "python\python.exe") -ArgumentList @(
        "-I", "-X", "utf8", "`"$(Join-Path $PSScriptRoot 'smoke_window_host.py')`"", "--port", "$port"
    ) -Wait -PassThru -NoNewWindow
    Assert ($hostSmoke.ExitCode -eq 0) "a native window loaded the app (smoke_window_host.py exited $($hostSmoke.ExitCode))"

    Step "Shut the app down (--shutdown-for-upgrade, as Setup does)"
    # The launcher waits for the supervisor and passes its exit code through.
    $shutdown = Start-Process -FilePath $Launcher -ArgumentList "--shutdown-for-upgrade" -Wait -PassThru
    Assert ($shutdown.ExitCode -eq 0) "--shutdown-for-upgrade exited 0"
    $gone = $false
    $deadline = (Get-Date).AddSeconds(60)
    while ((Get-Date) -lt $deadline) {
        $inside = @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -like "$AppDir\*" })
        if ($inside.Count -eq 0 -and $null -eq (Find-Server)) { $gone = $true; break }
        Start-Sleep -Seconds 1
    }
    if (-not $gone) {
        Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -like "$AppDir\*" } |
            ForEach-Object { Write-Host "still running: $($_.ProcessId) $($_.ExecutablePath) $($_.CommandLine)" }
    }
    Assert $gone "no process is left running from $AppDir (the whole tree stopped)"

    if ($KeepInstalled) {
        Write-Host "KeepInstalled: leaving $AppDir in place"
        return
    }

    Step "Uninstall silently"
    $uninstaller = Join-Path $AppDir "unins000.exe"
    Assert (Test-Path -LiteralPath $uninstaller) "uninstaller present"
    Run-Setup $uninstaller @(
        "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART",
        "/LOG=`"$(Join-Path $Work 'uninstall.log')`""
    ) "Uninstall"
    # The uninstaller finishes from a copy of itself in %TEMP%.
    $deadline = (Get-Date).AddSeconds(60)
    while ((Test-Path -LiteralPath $AppDir) -and (Get-Date) -lt $deadline) {
        Start-Sleep -Seconds 1
    }

    Step "Nothing left behind"
    if (Test-Path -LiteralPath $AppDir) {
        Get-ChildItem -LiteralPath $AppDir -Recurse -Force | Select-Object -First 40 |
            ForEach-Object { Write-Host "left: $($_.FullName)" }
    }
    Assert (-not (Test-Path -LiteralPath $AppDir)) "install directory removed"
    Assert (-not (Test-Path -LiteralPath $UninstallKey)) "uninstall entry removed"
    Assert (-not (Test-Path -LiteralPath $StartShortcut)) "Start menu shortcut removed"
    Assert (-not (Test-Path -LiteralPath "$Classes\fused-render")) "fused-render:// protocol removed"
    Assert (-not (Test-Path -LiteralPath "$Classes\Applications\$ExeName")) "Applications\$ExeName removed"
    Assert (-not (Test-Path -LiteralPath "$Classes\*\shell\$ContextMenuKey")) "right-click entry removed"
    $progIds = @(Get-ChildItem -LiteralPath $Classes -ErrorAction SilentlyContinue |
        Where-Object { $_.PSChildName -like "$ProgIdPrefix.*" })
    Assert ($progIds.Count -eq 0) "every $ProgIdPrefix.* ProgID removed ($($progIds.Count) left)"
    $leftovers = @(Get-ChildItem -LiteralPath $Classes -ErrorAction SilentlyContinue |
        Where-Object { $_.PSChildName -like ".*" } |
        ForEach-Object {
            $key = Join-Path $_.PSPath "OpenWithProgids"
            if (Test-Path -LiteralPath $key) {
                $properties = (Get-Item -LiteralPath $key).Property
                $properties | Where-Object { $_ -like "$ProgIdPrefix.*" }
            }
        })
    Assert ($leftovers.Count -eq 0) "no OpenWithProgids value points at us ($($leftovers -join ', '))"
    $run = Get-ItemProperty -LiteralPath $RunKey -Name "FusedRenderDesktop" -ErrorAction SilentlyContinue
    Assert ($null -eq $run) "no autostart entry left"

    Write-Host ""
    Write-Host "Installer smoke test passed for $Version"
} catch {
    $failed = $true
    Write-Host ""
    Write-Host "::error::$($_.Exception.Message)"
    Show-Logs
    throw
} finally {
    if ($failed -and -not $KeepInstalled) {
        # Best effort: do not leave a half-tested app running on the machine.
        Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -like "$AppDir\*" } |
            ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    }
}
