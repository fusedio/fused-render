#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif
#ifndef BundleDir
  #error "BundleDir must be provided"
#endif
#ifndef OutputDir
  #define OutputDir "..\..\dist"
#endif
#ifndef OutputBaseName
  #define OutputBaseName "FusedRenderPy-setup"
#endif
; "312" for CPython 3.12: names the interpreter's ._pth file checked in
; ActivatePayload. Passed by scripts\build_windows_installer.ps1 from
; scripts\desktop_bundle.json.
#ifndef PythonTag
  #define PythonTag "312"
#endif
; Per-user, no admin, UNSIGNED (docs/WINDOWS_NATIVE_DESIGN.md section 5): the
; installer carries no Authenticode signature, and updates are authenticated
; by the ed25519 manifest instead (fused_render/update/windows.py).
;
; The product identity (exe name, install dir, ProgID prefix, AppId GUID) is
; the one the Windows build shipped under before removal (D1359), unchanged,
; so an install from then upgrades in place. The same names are spelled in
; scripts\build_windows_installer.ps1, scripts\windows\
; generate_installer_registry.py and fused_render/update/_windows_stage.py.
#define AppUserModelId "Fused.FusedRender.Desktop"
#define ExeName "FusedRenderPy.exe"
#define InstalledIcon "{app}\payload\assets\icons\fused-render.ico"
#define UninstallKey "Software\Microsoft\Windows\CurrentVersion\Uninstall\{9F1D3C2A-6B4E-4A8F-9C3D-2E7B5A1F8D6C}_is1"

[Setup]
AppId={{9F1D3C2A-6B4E-4A8F-9C3D-2E7B5A1F8D6C}
AppName=Fused Render
AppVersion={#AppVersion}
AppPublisher=Fused
AppPublisherURL=https://fused.io
DefaultDirName={localappdata}\Programs\FusedRenderPy
DefaultGroupName=FusedRenderPy
DisableProgramGroupPage=yes
DisableDirPage=yes
UsePreviousAppDir=no
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.10240
OutputDir={#OutputDir}
OutputBaseFilename={#OutputBaseName}
SetupIconFile={#BundleDir}\assets\icons\fused-render.ico
UninstallDisplayIcon={#InstalledIcon}
; FastCompression: the CI smoke build (test.yml windows-desktop) throws its
; installer away minutes later, so it trades size for build time.
#ifdef FastCompression
Compression=lzma2/fast
SolidCompression=no
#else
Compression=lzma2/ultra64
SolidCompression=yes
#endif
WizardStyle=modern
CloseApplications=no
RestartApplications=no
ChangesAssociations=yes
SetupLogging=yes
; Serialize installer runs — an auto-update prompt launching setup can race a
; manual reinstall through ActivatePayload's rename dance otherwise.
SetupMutex=FusedRenderPySetup

[Files]
Source: "{#BundleDir}\{#ExeName}"; DestDir: "{app}\next"; Flags: ignoreversion
Source: "{#BundleDir}\python\*"; DestDir: "{app}\next\python"; Flags: recursesubdirs createallsubdirs ignoreversion
Source: "{#BundleDir}\assets\*"; DestDir: "{app}\next\assets"; Flags: recursesubdirs createallsubdirs ignoreversion
Source: "{#BundleDir}\payload.complete"; DestDir: "{app}\next"; Flags: ignoreversion; AfterInstall: ActivatePayload

[InstallDelete]
Type: filesandordirs; Name: "{app}\next"
Type: filesandordirs; Name: "{localappdata}\FusedRender\Desktop\cache"
Type: filesandordirs; Name: "{localappdata}\FusedRender\Desktop\runtime"
Type: filesandordirs; Name: "{localappdata}\FusedRender\Desktop\temp"
Type: filesandordirs; Name: "{localappdata}\FusedRender\Desktop\logs"
; The supervisor's cache and runtime dirs (supervisor/paths.py discover_windows).
; The Desktop\ lines above are the pre-D1359 layout, swept so an old install leaves nothing.
Type: filesandordirs; Name: "{localappdata}\FusedRender\cache"
Type: filesandordirs; Name: "{localappdata}\FusedRender\runtime"
; the [Icons] entries below were renamed from "FusedRender (Python Supervisor)"
; — Inno's uninstall log only tracks additions per run, so upgrading over an
; older install would otherwise leave these old .lnk files orphaned in the
; Start Menu.
Type: files; Name: "{group}\FusedRender (Python Supervisor).lnk"
Type: files; Name: "{group}\Uninstall FusedRender (Python Supervisor).lnk"
; Then from "FusedRenderPy\FusedRender": a folder nobody opens, and a name
; Start search misses for "fused render" or "render". Uninstall lives in
; Settings > Apps, so it gets no shortcut of its own any more.
Type: files; Name: "{group}\FusedRender.lnk"
Type: files; Name: "{group}\Uninstall FusedRender.lnk"
Type: dirifempty; Name: "{group}"

[Icons]
; Top level of the user's Start menu Programs (lowest privileges), named as
; the app names itself, so "fused", "render" and "fused render" all find it.
Name: "{autoprograms}\Fused Render"; Filename: "{app}\payload\{#ExeName}"; WorkingDir: "{localappdata}"; IconFilename: "{#InstalledIcon}"; AppUserModelID: "{#AppUserModelId}"

[Registry]
#include BundleDir + "\registry.iss"

[Run]
; Warm-import the server now so the OS on-access scan of the bundled native
; extensions is paid at install, not at first launch. Best effort: Setup
; ignores the exit code of a [Run] entry. Skipped with /NOWARM=1 (CI and the
; in-app updater), so only an interactive install runs it. Bounded: Setup
; waits on it with no timeout of its own, so the import ends itself after
; 120 s (a timer that calls os._exit) and exits hard when done, never held
; by a thread it started.
Filename: "{app}\payload\python\python.exe"; Parameters: "-I -X utf8 -c ""import os, threading; threading.Timer(120, os._exit, (0,)).start(); import fused_render.server.app; os._exit(0)"""; StatusMsg: "Preparing FusedRender for first launch (one-time)..."; Flags: runhidden waituntilterminated; Check: WantsWarm
Filename: "{app}\payload\{#ExeName}"; WorkingDir: "{localappdata}"; Description: "Launch FusedRender"; Flags: nowait postinstall skipifsilent
; The in-app updater (fused_render/update/_windows_stage.py) runs Setup with
; /VERYSILENT /RELAUNCH=1: the postinstall entry above is skipped when silent,
; so this one brings the app back after an update. A plain silent install
; (CI, a managed rollout) passes no /RELAUNCH and starts nothing.
Filename: "{app}\payload\{#ExeName}"; WorkingDir: "{localappdata}"; Flags: nowait; Check: WantsRelaunch

[UninstallDelete]
Type: filesandordirs; Name: "{app}"
; Installers the in-app updater downloaded (fused_render/update/_windows_stage.py).
Type: filesandordirs; Name: "{localappdata}\fused-render\updates"
Type: dirifempty; Name: "{localappdata}\fused-render"
Type: filesandordirs; Name: "{localappdata}\FusedRender\Desktop\cache"
Type: filesandordirs; Name: "{localappdata}\FusedRender\Desktop\runtime"
Type: filesandordirs; Name: "{localappdata}\FusedRender\Desktop\temp"
Type: filesandordirs; Name: "{localappdata}\FusedRender\Desktop\logs"
; The supervisor's cache and runtime dirs (supervisor/paths.py discover_windows).
; The Desktop\ lines above are the pre-D1359 layout, swept so an old install leaves nothing.
Type: filesandordirs; Name: "{localappdata}\FusedRender\cache"
Type: filesandordirs; Name: "{localappdata}\FusedRender\runtime"
Type: dirifempty; Name: "{localappdata}\FusedRender\Desktop"
Type: dirifempty; Name: "{localappdata}\FusedRender"

[Code]
var
  PayloadPrepared: Boolean;
  PayloadActivated: Boolean;

function WantsRelaunch(): Boolean;
begin
  Result := ExpandConstant('{param:RELAUNCH|0}') = '1';
end;

function WantsWarm(): Boolean;
begin
  Result := ExpandConstant('{param:NOWARM|0}') <> '1';
end;

function NextVersionPart(var Version: String): Integer;
var
  Separator: Integer;
  Part: String;
begin
  Separator := Pos('.', Version);
  if Separator = 0 then
  begin
    Part := Version;
    Version := '';
  end
  else
  begin
    Part := Copy(Version, 1, Separator - 1);
    Delete(Version, 1, Separator);
  end;
  Result := StrToIntDef(Part, 0);
end;

function CompareVersions(Left, Right: String): Integer;
var
  Index: Integer;
  LeftPart: Integer;
  RightPart: Integer;
begin
  Result := 0;
  for Index := 1 to 4 do
  begin
    LeftPart := NextVersionPart(Left);
    RightPart := NextVersionPart(Right);
    if LeftPart < RightPart then
    begin
      Result := -1;
      Exit;
    end;
    if LeftPart > RightPart then
    begin
      Result := 1;
      Exit;
    end;
  end;
end;

function InitializeSetup(): Boolean;
var
  InstalledVersion: String;
begin
  { Older updaters launch Setup without lpDirectory, so Setup inherits the
    running app's payload\ working directory and locks the very directory the
    upgrade must rename. Release that inherited directory before doing anything
    else. Newer updaters also pass a safe lpDirectory, but the installer must
    remain self-sufficient for upgrades from already-shipped versions. }
  Result := SetCurrentDir(ExpandConstant('{tmp}'));
  if not Result then
  begin
    MsgBox('Setup could not switch to its temporary working directory.',
      mbError, MB_OK);
    Exit;
  end;
  if RegQueryStringValue(HKCU, '{#UninstallKey}', 'DisplayVersion', InstalledVersion) and
    (CompareVersions('{#AppVersion}', InstalledVersion) < 0) then
  begin
    MsgBox('A newer FusedRender version is already installed.', mbError, MB_OK);
    Result := False;
  end;
end;

function ShutdownSupervisor(): Boolean;
var
  ResultCode: Integer;
  Supervisor: String;
begin
  Supervisor := ExpandConstant('{app}\payload\{#ExeName}');
  if not FileExists(Supervisor) then
    Supervisor := ExpandConstant('{app}\{#ExeName}');
  Result := (not FileExists(Supervisor)) or
    (Exec(Supervisor, '--shutdown-for-upgrade', '', SW_HIDE,
      ewWaitUntilTerminated, ResultCode) and (ResultCode = 0));
end;

function RenameWithRetry(const OldDir, NewDir: String): Boolean;
var
  Attempt: Integer;
begin
  { The supervisor's --shutdown-for-upgrade sweeps its process tree before this
    runs, but a terminated process's handles release asynchronously (and AV /
    the indexer may briefly hold a freshly written dir). Retry ~15s so the swap
    rides out that residue instead of failing the whole upgrade. }
  for Attempt := 1 to 30 do
  begin
    Result := RenameFile(OldDir, NewDir);
    if Result then
      Exit;
    Sleep(500);
  end;
end;

procedure RecoverPayload();
var
  CurrentPayload: String;
  PreviousPayload: String;
begin
  CurrentPayload := ExpandConstant('{app}\payload');
  PreviousPayload := ExpandConstant('{app}\previous');
  if not DirExists(CurrentPayload) and DirExists(PreviousPayload) and
    not RenameWithRetry(PreviousPayload, CurrentPayload) then
    RaiseException('The previous FusedRender payload could not be recovered.');
end;

procedure KillPayloadStragglers();
var
  Locator, WMI, Results: Variant;
  Pattern: String;
  I: Integer;
begin
  { Detached workers (template daemons) outlive the app and hold
    payload\ locked; old payloads' --shutdown-for-upgrade exits 0 without
    sweeping them when no supervisor is running. Best-effort: a WMI failure
    just leaves RenameWithRetry to ride out whatever survives.

    Scoped to payload\, not the whole install dir: the first-phase uninstaller
    (unins000.exe in the install dir) is alive and waiting on the copy of itself that runs
    this code, and terminating it makes a silent uninstall report exit code 1
    to whoever is waiting on it. }
  try
    Pattern := ExpandConstant('{app}\payload\');
    StringChangeEx(Pattern, '\', '\\', True);
    Locator := CreateOleObject('WbemScripting.SWbemLocator');
    WMI := Locator.ConnectServer('.', 'root\CIMV2');
    Results := WMI.ExecQuery(Format(
      'SELECT * FROM Win32_Process WHERE ExecutablePath LIKE ''%s%%''', [Pattern]));
    for I := 0 to Results.Count - 1 do
      try
        Results.ItemIndex(I).Terminate(1);
      except
      end;
  except
  end;
end;

function PreparePayloadForInstall(): String;
var
  CurrentPayload: String;
  PreviousPayload: String;
begin
  Result := '';
  CurrentPayload := ExpandConstant('{app}\payload');
  PreviousPayload := ExpandConstant('{app}\previous');
  if not DirExists(CurrentPayload) then
    Exit;

  { Move the installed tree before Inno begins applying files or metadata. A
    lock is therefore a PrepareToInstall failure (exit code 7), not an
    AfterInstall expression error that Inno reports but then continues past. }
  if DirExists(PreviousPayload) then
  begin
    DelTree(PreviousPayload, True, True, True);
    if DirExists(PreviousPayload) then
    begin
      Result := 'The previous FusedRender payload could not be removed.';
      Exit;
    end;
  end;
  if not RenameWithRetry(CurrentPayload, PreviousPayload) then
  begin
    Result := 'The installed FusedRender payload could not be moved. Exit it from the tray and retry setup.';
    Exit;
  end;
  PayloadPrepared := True;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Result := '';
  if CompareText(ExpandConstant('{app}'),
    ExpandConstant('{localappdata}\Programs\FusedRenderPy')) <> 0 then
    Result := 'FusedRender must be installed in its private application directory.'
  else
  begin
    RecoverPayload();
    if not ShutdownSupervisor() then
      Result := 'FusedRender could not be stopped. Exit it from the tray and retry setup.'
    else
    begin
      KillPayloadStragglers();
      Result := PreparePayloadForInstall();
    end;
  end;
end;

procedure RestorePreviousPayload();
var
  CurrentPayload: String;
  PreviousPayload: String;
begin
  CurrentPayload := ExpandConstant('{app}\payload');
  PreviousPayload := ExpandConstant('{app}\previous');
  if not DirExists(CurrentPayload) and DirExists(PreviousPayload) then
    RenameWithRetry(PreviousPayload, CurrentPayload);
end;

procedure ActivatePayload();
var
  CurrentPayload: String;
  NewPayload: String;
  PreviousPayload: String;
begin
  CurrentPayload := ExpandConstant('{app}\payload');
  NewPayload := ExpandConstant('{app}\next');
  PreviousPayload := ExpandConstant('{app}\previous');
  if not FileExists(NewPayload + '\{#ExeName}') or
    not FileExists(NewPayload + '\python\python.exe') or
    not FileExists(NewPayload + '\python\pythonw.exe') or
    not FileExists(NewPayload + '\python\uv.exe') or
    not FileExists(NewPayload + '\python\python{#PythonTag}._pth') or
    not FileExists(NewPayload + '\python\Lib\site-packages\fused_render\__init__.py') or
    not FileExists(NewPayload + '\python\Lib\site-packages\fused_render\supervisor\__main__.py') or
    not FileExists(NewPayload + '\python\Lib\site-packages\fused_render\static\shell-dist\index.html') then
  begin
    RestorePreviousPayload();
    RaiseException('The new FusedRender payload is incomplete.');
  end;
  { Fresh installs have no prepared payload. Keep the old fallback for repair
    installs whose tree appeared between PrepareToInstall and extraction. }
  if DirExists(CurrentPayload) and not RenameWithRetry(CurrentPayload, PreviousPayload) then
    RaiseException('The installed FusedRender payload could not be moved.');
  if not RenameWithRetry(NewPayload, CurrentPayload) then
  begin
    { Roll back with the same retry: the compensation rename races the identical
      transient locks, so a plain RenameFile here could leave no payload dir. }
    RestorePreviousPayload();
    RaiseException('The new FusedRender payload could not be activated.');
  end;
  PayloadActivated := True;
end;

function InitializeUninstall(): Boolean;
begin
  RecoverPayload();
  Result := ShutdownSupervisor();
  if Result then
    KillPayloadStragglers()
  else
    MsgBox('FusedRender could not be stopped. Exit it from the tray and retry uninstall.',
      mbError, MB_OK);
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then
  begin
    if PayloadActivated then
    begin
      DelTree(ExpandConstant('{app}\previous'), True, True, True);
    end;
  end;
end;

procedure DeinitializeSetup();
var
  ResultCode: Integer;
  Supervisor: String;
begin
  { Cancel, extraction failure, or a failed activation must not strand the old
    install under previous\. RecoverPayload on the next setup run is the second
    safety net for hard process termination or power loss. }
  if PayloadPrepared and not PayloadActivated then
    RestorePreviousPayload();
  { An in-app update (/RELAUNCH=1) that did not install must not leave the
    user with no app at all: it runs silently, after the app has already
    quit, so start the version that is still there. The [Run] entry does this
    for the success case. }
  if WantsRelaunch() and not PayloadActivated then
  begin
    Supervisor := ExpandConstant('{localappdata}\Programs\FusedRenderPy\payload\{#ExeName}');
    if FileExists(Supervisor) then
      Exec(Supervisor, '', ExpandConstant('{localappdata}'), SW_SHOWNORMAL,
        ewNoWait, ResultCode);
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  StartupCommand: String;
  Supervisor: String;
begin
  if CurUninstallStep = usUninstall then
  begin
    { startup.py writes '"<exe>" --startup' — match on the quoted exe prefix
      so the entry is removed whatever arguments follow it. }
    Supervisor := ExpandConstant('{app}\payload\{#ExeName}');
    if RegQueryStringValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Run',
      'FusedRenderDesktop', StartupCommand) and
      (Pos(Lowercase('"' + Supervisor + '"'), Lowercase(StartupCommand)) = 1) then
      RegDeleteValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Run',
        'FusedRenderDesktop');
  end;
end;
