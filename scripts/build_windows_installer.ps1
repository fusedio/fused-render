# Build the Fused Render Windows desktop app as a per-user Inno Setup installer.
#
# Stages: wheel build -> relocatable CPython (python-build-standalone, via uv)
# -> pip install the desktop extras -> pre-install DuckDB extensions -> copy uv
# -> prune -> smoke tests -> bytecode -> Inno Setup. The result is
# dist\FusedRenderPy-<version>-setup.exe: no admin, UNSIGNED (updates are
# authenticated by the ed25519 manifest instead, docs/WINDOWS_NATIVE_DESIGN.md
# section 5.2). The Windows mirror of scripts/build_linux_appimage.sh; what goes
# into the interpreter is shared with it through scripts/desktop_bundle.json.
#
# Runs on Windows only. CI (test.yml `windows-desktop`, release.yml
# `build-windows-release`) is where it is exercised.
[CmdletBinding()]
param(
    # Stop after staging the payload (no Inno Setup needed).
    [switch]$SkipInstaller,
    # Fast, weak compression for a throwaway CI smoke build. Also switched on
    # by FUSED_RENDER_INSTALLER_FAST=1 (the Windows spelling of the AppImage
    # script's FUSED_RENDER_APPIMAGE_COMPRESSION_LEVEL).
    [switch]$FastCompression,
    [string]$Iscc = ""
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$BuildDir = Join-Path $RepoRoot "build\windows"
$StageDir = Join-Path $BuildDir "stage"
$PythonCache = Join-Path $BuildDir "python-cache"
$PythonRoot = Join-Path $StageDir "python"
$DistDir = Join-Path $RepoRoot "dist"
# The identity the Windows build shipped under before removal (D1359): kept so
# an existing install upgrades in place. Must match scripts\windows\installer.iss
# and scripts\windows\generate_installer_registry.py.
$ExeName = "FusedRenderPy.exe"
if ($env:FUSED_RENDER_INSTALLER_FAST) {
    $FastCompression = $true
}
# Shared with scripts/build_linux_appimage.sh (tests/test_windows_installer.py).
$Bundle = Get-Content (Join-Path $PSScriptRoot "desktop_bundle.json") -Raw | ConvertFrom-Json
$PythonVersion = [string]$Bundle.python_version
$PythonTag = $PythonVersion.Replace(".", "")
$Extras = (@($Bundle.extras) + @([string]$Bundle.platform_extra.windows)) -join ","
$DuckdbExtensionNames = @($Bundle.duckdb_extensions)

function Invoke-Native([string]$Command, [string[]]$Arguments) {
    $previousPreference = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        & $Command @Arguments
        $exitCode = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $previousPreference
    }
    if ($exitCode -ne 0) {
        throw "$Command failed with exit code $exitCode"
    }
}

function Resolve-Tool([string]$Name, [string[]]$Candidates) {
    $command = Get-Command $Name -ErrorAction SilentlyContinue
    if ($command) {
        return $command.Source
    }
    foreach ($candidate in $Candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate)) {
            return $candidate
        }
    }
    throw "$Name was not found"
}

function Resolve-VcVars() {
    $vswhere = Join-Path ${env:ProgramFiles(x86)} "Microsoft Visual Studio\Installer\vswhere.exe"
    if (Test-Path -LiteralPath $vswhere) {
        $vsPath = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
        if ($vsPath) {
            $candidate = Join-Path $vsPath "VC\Auxiliary\Build\vcvars64.bat"
            if (Test-Path -LiteralPath $candidate) {
                return $candidate
            }
        }
    }
    # Fall back to a direct BuildTools glob (this machine's VS 2019 BuildTools
    # layout, no vswhere available in PATH).
    $glob = Get-ChildItem -Path "${env:ProgramFiles(x86)}\Microsoft Visual Studio\*\*\VC\Auxiliary\Build\vcvars64.bat" -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if ($glob) {
        return $glob.FullName
    }
    return $null
}

function Build-Launcher([string]$OutputExe) {
    $source = Join-Path $RepoRoot "windows\launcher\launcher.c"
    # The .rc embeds fused-render.ico so Explorer, the taskbar, and the "Open
    # with" picker all show the app icon (the picker ignores DefaultIcon and
    # reads the exe's own icon). rc.exe finds the .ico via the /i include path.
    $rc = Join-Path $RepoRoot "windows\launcher\launcher.rc"
    $iconDir = Join-Path $RepoRoot "fused_render\assets"
    $res = Join-Path $BuildDir "launcher.res"
    $vcvars = Resolve-VcVars
    if ($vcvars) {
        Write-Host "Building launcher with cl.exe ($vcvars)"
        $cmd = "call `"$vcvars`" >nul 2>&1 && rc.exe /nologo /i `"$iconDir`" /fo `"$res`" `"$rc`" && cl.exe /nologo /W3 /O2 /DUNICODE /D_UNICODE `"$source`" `"$res`" /Fe:`"$OutputExe`" /link /SUBSYSTEM:WINDOWS user32.lib"
        cmd.exe /c $cmd
        if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $OutputExe)) {
            throw "cl.exe failed to build the launcher"
        }
        return
    }
    # No MSVC found - fall back to a pinned zig cc (single ~80MB download,
    # no admin/VS install required). Not exercised on this machine (cl.exe is
    # present), kept for a from-scratch dev box.
    $zigVersion = "0.13.0"
    $zigDir = Join-Path $BuildDir "tools\zig"
    $zigExe = Join-Path $zigDir "zig-windows-x86_64-$zigVersion\zig.exe"
    if (-not (Test-Path -LiteralPath $zigExe)) {
        New-Item -ItemType Directory -Force -Path $zigDir | Out-Null
        $archive = Join-Path $zigDir "zig.zip"
        Invoke-WebRequest -Uri "https://ziglang.org/download/$zigVersion/zig-windows-x86_64-$zigVersion.zip" -OutFile $archive
        Expand-Archive -Path $archive -DestinationPath $zigDir -Force
    }
    Invoke-Native $zigExe @("rc", "/i", $iconDir, "/fo", $res, $rc)
    Invoke-Native $zigExe @("cc", "-municode", "-mwindows", "-O2", "-DUNICODE", "-D_UNICODE", $source, $res, "-o", $OutputExe, "-luser32")
}

$Uv = Resolve-Tool "uv" @()
$initPy = Get-Content (Join-Path $RepoRoot "fused_render\__init__.py") -Raw
if ($initPy -notmatch '(?m)^__version__\s*=\s*"([^"]+)"') {
    throw "project version not found"
}
$Version = $Matches[1]
$Branch = "$(& git -C $RepoRoot branch --show-current)".Trim()
if ($LASTEXITCODE -ne 0) {
    throw "could not resolve the Git branch"
}
if (-not $Branch) {
    # detached HEAD (a tag checkout in release CI)
    $Branch = "$(& git -C $RepoRoot rev-parse --short HEAD)".Trim()
}
Write-Host "Building FusedRender $Version from $Branch"

New-Item -ItemType Directory -Force -Path $BuildDir, $DistDir | Out-Null
Get-ChildItem -Path $DistDir -Filter "fused_render-*.whl" -ErrorAction SilentlyContinue |
    Remove-Item -Force
$env:FUSED_RENDER_BRANCH = ""
Invoke-Native $Uv @("build", "--wheel", "--out-dir", $DistDir, $RepoRoot)
$wheel = Get-ChildItem -Path $DistDir -Filter "fused_render-$Version-*.whl" |
    Select-Object -First 1
if (-not $wheel) {
    throw "wheel build did not produce fused-render $Version"
}

Remove-Item -LiteralPath $StageDir -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $StageDir | Out-Null
Build-Launcher (Join-Path $StageDir $ExeName)

Remove-Item -LiteralPath $PythonCache -Recurse -Force -ErrorAction SilentlyContinue
Invoke-Native $Uv @(
    "python", "install", $PythonVersion, "--install-dir", $PythonCache, "--no-bin", "--no-registry"
)
$runtime = Get-ChildItem -Path $PythonCache -Directory -Filter "cpython-$PythonVersion*-windows-*" |
    Select-Object -First 1
if (-not $runtime) {
    throw "uv did not install a CPython $PythonVersion Windows runtime"
}
Move-Item -LiteralPath $runtime.FullName -Destination $PythonRoot

$bundlePython = Join-Path $PythonRoot "python.exe"
$bundlePythonw = Join-Path $PythonRoot "pythonw.exe"
if (-not (Test-Path -LiteralPath $bundlePython) -or -not (Test-Path -LiteralPath $bundlePythonw)) {
    throw "staged Python runtime is incomplete"
}
Remove-Item -LiteralPath (Join-Path $PythonRoot "Lib\EXTERNALLY-MANAGED") -Force -ErrorAction SilentlyContinue
# A ._pth file disables Python's normal "prepend the invoked script's own
# directory to sys.path" behavior, which _child.py's worker subprocess relies
# on (it does a top-level `from _binding import ...`, invoked as
# `[sys.executable, .../fused_render/_child.py]` by executor.py, not as a
# package module) - so fused_render's own install dir must be listed
# explicitly, or every /api/run call through the built-in executor fails with
# ModuleNotFoundError in the packaged app.
#
# A ._pth file also puts the interpreter in isolated mode, so PYTHON*
# environment variables (PYTHONUTF8 included) are ignored by it: UTF-8 mode has
# to be asked for with `-X utf8` on the command line, as the launcher does.
@("python$PythonTag.zip", "DLLs", "Lib", ".", "Lib\site-packages", "Lib\site-packages\fused_render", "import site") |
    Set-Content -Path (Join-Path $PythonRoot "python$PythonTag._pth") -Encoding Ascii

Write-Host "Installing wheel[$Extras]"
Invoke-Native $Uv @("pip", "install", "--python", $bundlePython, "$($wheel.FullName)[$Extras]")

# pywin32's win32*.pyd files load pythoncomXX.dll / pywintypesXX.dll from
# pywin32_system32\ at import time. That folder is normally added to the
# loader's search path by pywin32's postinstall script (which also does COM
# registration we don't need here and that needs admin rights); the portable
# equivalent for an embeddable-style runtime is simpler and OS-level: Windows
# always searches the directory of the running exe first, so copy the DLLs
# next to python.exe/pythonw.exe directly.
$pywin32System32 = Join-Path $PythonRoot "Lib\site-packages\pywin32_system32"
if (Test-Path -LiteralPath $pywin32System32) {
    Copy-Item -Path (Join-Path $pywin32System32 "*.dll") -Destination $PythonRoot -Force
}

# The WebView2 SDK assemblies the native-window host loads through pythonnet
# (fused_render\supervisor\_win32\window_host.py), from the NuGet package
# pinned in webview2.json and checked against its SHA-256. The runtime itself
# comes with Windows. Placed beside the pin inside the installed package, where
# supervisor\_win32\windows.py looks for them.
$webview2Pin = Get-Content (Join-Path $RepoRoot "fused_render\supervisor\_win32\webview2.json") -Raw | ConvertFrom-Json
$webview2Cache = Join-Path $BuildDir "webview2-$($webview2Pin.version)"
$webview2Package = Join-Path $webview2Cache "package.zip"
New-Item -ItemType Directory -Force -Path $webview2Cache | Out-Null
if (-not (Test-Path -LiteralPath $webview2Package) -or
    (Get-FileHash -LiteralPath $webview2Package -Algorithm SHA256).Hash -ne $webview2Pin.sha256) {
    $id = ([string]$webview2Pin.package).ToLowerInvariant()
    $url = "https://api.nuget.org/v3-flatcontainer/$id/$($webview2Pin.version)/$id.$($webview2Pin.version).nupkg"
    Write-Host "Downloading $url"
    Invoke-WebRequest -Uri $url -OutFile $webview2Package
}
$webview2Hash = (Get-FileHash -LiteralPath $webview2Package -Algorithm SHA256).Hash
if ($webview2Hash -ne $webview2Pin.sha256) {
    throw "WebView2 SDK checksum mismatch: got $webview2Hash, webview2.json pins $($webview2Pin.sha256)"
}
$webview2Unpacked = Join-Path $webview2Cache "unpacked"
Remove-Item -LiteralPath $webview2Unpacked -Recurse -Force -ErrorAction SilentlyContinue
Expand-Archive -LiteralPath $webview2Package -DestinationPath $webview2Unpacked
$webview2Dir = Join-Path $PythonRoot "Lib\site-packages\fused_render\supervisor\_win32\webview2"
New-Item -ItemType Directory -Force -Path $webview2Dir | Out-Null
foreach ($relative in @(
    "lib\net462\Microsoft.Web.WebView2.Core.dll",
    "lib\net462\Microsoft.Web.WebView2.WinForms.dll",
    "runtimes\win-x64\native\WebView2Loader.dll",
    "LICENSE.txt"
)) {
    $source = Join-Path $webview2Unpacked $relative
    if (-not (Test-Path -LiteralPath $source)) {
        throw "WebView2 SDK $($webview2Pin.version) has no $relative"
    }
    Copy-Item -LiteralPath $source -Destination $webview2Dir -Force
}

$duckdbExtensions = Join-Path $PythonRoot "duckdb_extensions"
New-Item -ItemType Directory -Force -Path $duckdbExtensions | Out-Null
Invoke-Native $bundlePython (@(
    "-I", "-c",
    "import duckdb, sys; con = duckdb.connect(config=dict(extension_directory=sys.argv[1])); [con.install_extension(name) for name in sys.argv[2:]]",
    $duckdbExtensions
) + $DuckdbExtensionNames)

# Prune dead weight, the same things the AppImage build drops (the lists live
# in desktop_bundle.json): package test suites, and packages that are declared
# dependencies but never imported by the app.
$sitePackages = Join-Path $PythonRoot "Lib\site-packages"
foreach ($name in @($Bundle.prune_dir_names)) {
    Get-ChildItem -Path $sitePackages -Directory -Recurse -Filter $name -ErrorAction SilentlyContinue |
        Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
}
foreach ($package in @($Bundle.prune_packages)) {
    Remove-Item -LiteralPath (Join-Path $sitePackages $package) -Recurse -Force -ErrorAction SilentlyContinue
    Get-ChildItem -Path $sitePackages -Directory -Filter "$package-*.dist-info" -ErrorAction SilentlyContinue |
        Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
}
Get-ChildItem -Path $PythonRoot -Directory -Recurse -Filter "__pycache__" -ErrorAction SilentlyContinue |
    Remove-Item -Recurse -Force
Get-ChildItem -Path (Join-Path $PythonRoot "Scripts") -Filter "*.exe" -ErrorAction SilentlyContinue |
    Remove-Item -Force
Copy-Item -LiteralPath $Uv -Destination (Join-Path $PythonRoot "uv.exe") -Force

$icons = Join-Path $StageDir "assets\icons"
New-Item -ItemType Directory -Force -Path $icons | Out-Null
Copy-Item -LiteralPath (Join-Path $RepoRoot "fused_render\assets\fused-render.ico") -Destination $icons -Force
# Per-category document icons (scripts\windows\gen_file_icons.py). The registry
# generator only points a ProgID at an icon that exists in this directory.
$fileIcons = Join-Path $RepoRoot "fused_render\assets\file_icons"
if (Test-Path -LiteralPath $fileIcons) {
    Copy-Item -Path (Join-Path $fileIcons "*.ico") -Destination $icons -Force
}

# --no-project: the script is stdlib-only (plus its sibling file_associations),
# so a plain `uv run` would resolve+install the WHOLE project — minutes of work
# whose only effect on this build is a new way to fail. It is how v0.3.13 lost
# its installer: an extra's dependency was unresolvable on one of the Python
# versions `requires-python` allows, and this line, not the bundle, is what uv
# refused.
Invoke-Native $Uv @(
    "run", "--no-project", "python",
    (Join-Path $RepoRoot "scripts\windows\generate_installer_registry.py"),
    (Join-Path $StageDir "registry.iss")
)
Set-Content -Path (Join-Path $StageDir "payload.complete") -Encoding Ascii -Value $Version

# supervisor.core imports the win32 backend (supervisor\_backend.py), so a
# missing backend dependency fails here, at build time, with its name.
Invoke-Native $bundlePython @(
    "-I", "-c",
    "import duckdb, fused_render, fused_render.cli, fused_render.supervisor.core, fused_render.update.windows, pystray, cryptography; print('bundle imports ok')"
)
# The window host's toolkit, loaded for real: .NET Framework through
# pythonnet, WinForms and the WebView2 SDK. The WebView2 Runtime is not
# required for this check (a build machine may lack it), only for windows.
Invoke-Native $bundlePython @(
    "-I", "-X", "utf8", "-c",
    "import ctypes, pythonnet; pythonnet.load('netfx'); import clr; from fused_render.supervisor._win32 import windows as w; ctypes.WinDLL(str(w.WEBVIEW2_DIR / 'WebView2Loader.dll')); clr.AddReference('System.Windows.Forms'); [clr.AddReference(str(w.WEBVIEW2_DIR / n)) for n in w.WEBVIEW2_FILES[:2]]; from Microsoft.Web.WebView2 import Core, WinForms; print('webview2 sdk ok', w.unavailable_reason())"
)
Invoke-Native (Join-Path $PythonRoot "uv.exe") @("--version")
$probe = Join-Path $env:TEMP "fused_render_installer_probe_$PID.py"
$request = Join-Path $env:TEMP "fused_render_installer_request_$PID.json"
try {
    Set-Content -Path $probe -Encoding Ascii -Value "import duckdb`ndef main():`n    return {'value': duckdb.sql('select 42').fetchone()[0]}"
    $payload = @{ path = $probe; params = @{} } | ConvertTo-Json -Compress
    Set-Content -Path $request -Encoding Ascii -NoNewline -Value $payload
    $child = Join-Path $PythonRoot "Lib\site-packages\fused_render\_child.py"
    $output = & cmd.exe /d /c "`"$bundlePython`" `"$child`" < `"$request`""
    if ($LASTEXITCODE -ne 0 -or $output -notmatch '"value"\s*:\s*42') {
        throw "staged _child.py smoke test failed: $output"
    }
} finally {
    Remove-Item -LiteralPath $probe, $request -Force -ErrorAction SilentlyContinue
}
Get-ChildItem -Path $PythonRoot -Directory -Recurse -Filter "__pycache__" -ErrorAction SilentlyContinue |
    Remove-Item -Recurse -Force

# Precompile bytecode into the payload (unchecked-hash, so the installer's fresh
# mtimes never invalidate it) as the final payload step — after the strip above,
# else source-only recompiles the whole tree on first import (PY cold-start).
Invoke-Native $bundlePython @(
    "-I", "-c",
    "import compileall, py_compile, sys; compileall.compile_dir(sys.argv[1], quiet=1, workers=0, invalidation_mode=py_compile.PycInvalidationMode.UNCHECKED_HASH)",
    (Join-Path $PythonRoot "Lib")
)
$pycCount = (Get-ChildItem -Path (Join-Path $PythonRoot "Lib") -Recurse -Filter "*.pyc" -ErrorAction SilentlyContinue | Measure-Object).Count
if ($pycCount -lt 1000) {
    throw "bytecode precompile produced only $pycCount .pyc - expected the full dependency tree"
}
Write-Host "Precompiled $pycCount .pyc into the payload"

if ($SkipInstaller) {
    Write-Host "Staged bundle: $StageDir"
    exit 0
}
if (-not $Iscc) {
    $Iscc = Resolve-Tool "iscc" @(
        (Join-Path $env:LOCALAPPDATA "Programs\Inno Setup 6\ISCC.exe"),
        (Join-Path ${env:ProgramFiles(x86)} "Inno Setup 6\ISCC.exe"),
        (Join-Path $env:ProgramFiles "Inno Setup 6\ISCC.exe")
    )
}
$setupName = "FusedRenderPy-$Version-setup"
$isccArguments = @(
    "/DAppVersion=$Version",
    "/DPythonTag=$PythonTag",
    "/DBundleDir=$StageDir",
    "/DOutputDir=$DistDir",
    "/DOutputBaseName=$setupName"
)
if ($FastCompression) {
    $isccArguments += "/DFastCompression=1"
}
$isccArguments += (Join-Path $RepoRoot "scripts\windows\installer.iss")
Invoke-Native $Iscc $isccArguments
$installer = Join-Path $DistDir "$setupName.exe"
if (-not (Test-Path -LiteralPath $installer)) {
    throw "Inno Setup did not produce $installer"
}
Write-Host "Installer: $installer"
