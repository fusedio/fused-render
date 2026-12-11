/* FusedRender launcher stub — the only native (non-Python) piece of the
 * Windows desktop app (docs/WINDOWS_NATIVE_DESIGN.md, docs/DESKTOP_SUPERVISOR.md).
 *
 * This is deliberately NOT the supervisor. It exists only because Explorer /
 * Start-Menu / "Open with" need a real windowless .exe to point at, and the
 * private CPython we bundle can't itself be that target (pythonw.exe would
 * show as generic "Python" in Open-With, and per-invocation argv handling
 * needs to live somewhere stable across supervisor rewrites). It execs
 * `pythonw.exe -I -X utf8 -m fused_render.supervisor <args>` and gets out of
 * the way — all argument parsing, single-instance logic, job-object ownership,
 * and tray/IPC live in fused_render/supervisor/*.py.
 *
 * Built by scripts/build_windows_installer.ps1 (cl.exe if present, else a
 * pinned zig cc) at release time only — day-to-day supervisor iteration runs
 * `python -m fused_render.supervisor` directly and never touches this.
 */
#include <windows.h>
#include <wchar.h>

int WINAPI wWinMain(HINSTANCE hInstance, HINSTANCE hPrevInstance,
                     PWSTR pCmdLine, int nCmdShow) {
    wchar_t self_path[MAX_PATH];
    DWORD len = GetModuleFileNameW(NULL, self_path, MAX_PATH);
    if (len == 0 || len == MAX_PATH) {
        MessageBoxW(NULL, L"FusedRender could not locate its own install directory.",
                    L"FusedRender", MB_OK | MB_ICONERROR);
        return 1;
    }

    /* Strip the file name, leaving the install dir (payload\). */
    wchar_t install_dir[MAX_PATH];
    wcscpy_s(install_dir, MAX_PATH, self_path);
    wchar_t *last_slash = wcsrchr(install_dir, L'\\');
    if (last_slash != NULL) {
        *last_slash = L'\0';
    }

    wchar_t pythonw_path[MAX_PATH];
    swprintf_s(pythonw_path, MAX_PATH, L"%s\\python\\pythonw.exe", install_dir);

    /* Build: "<pythonw>" -I -X utf8 -m fused_render.supervisor <passthrough argv>
     *
     * -X utf8, not PYTHONUTF8=1: the bundled interpreter runs isolated (-I,
     * and the python3xx._pth beside it), which ignores every PYTHON* variable,
     * so the command line is the only place UTF-8 mode can be asked for. */
    wchar_t command_line[32768];
    int written = swprintf_s(command_line, 32768,
                              L"\"%s\" -I -X utf8 -m fused_render.supervisor", pythonw_path);
    if (written < 0) {
        MessageBoxW(NULL, L"FusedRender could not build its launch command line.",
                    L"FusedRender", MB_OK | MB_ICONERROR);
        return 1;
    }
    if (pCmdLine != NULL && pCmdLine[0] != L'\0') {
        /* swprintf_s on overflow empties the destination and returns -1 (or
         * fail-fasts under MSVC's invalid-parameter handler) — either way the
         * file argument would be silently dropped. Pre-check the length so
         * overflow is a loud error on every toolchain, never a quiet launch
         * without the file. */
        size_t remaining = 32768 - (size_t)written;
        if (wcslen(pCmdLine) + 2 > remaining ||  /* leading space + null */
            swprintf_s(command_line + written, remaining, L" %s", pCmdLine) < 0) {
            MessageBoxW(NULL,
                        L"FusedRender could not open this path: the command line "
                        L"is too long for Windows to pass through.",
                        L"FusedRender", MB_OK | MB_ICONERROR);
            return 1;
        }
    }

    BOOL shutdown_for_upgrade = (pCmdLine != NULL &&
                                  wcsstr(pCmdLine, L"--shutdown-for-upgrade") != NULL);

    STARTUPINFOW si;
    PROCESS_INFORMATION pi;
    ZeroMemory(&si, sizeof(si));
    si.cb = sizeof(si);
    ZeroMemory(&pi, sizeof(pi));

    BOOL ok = CreateProcessW(
        pythonw_path, command_line, NULL, NULL, FALSE,
        CREATE_NO_WINDOW, NULL, NULL, &si, &pi);

    if (!ok) {
        wchar_t message[MAX_PATH + 256];
        swprintf_s(message, MAX_PATH + 256,
                   L"FusedRender could not start (missing private Python runtime?):\n\n%s",
                   pythonw_path);
        MessageBoxW(NULL, message, L"FusedRender", MB_OK | MB_ICONERROR);
        return 1;
    }
    CloseHandle(pi.hThread);

    int exit_code = 0;
    if (shutdown_for_upgrade) {
        /* The installer's upgrade step execs us with --shutdown-for-upgrade
         * and waits synchronously for our exit code — propagate the
         * supervisor's own exit code so a failed shutdown blocks the
         * upgrade instead of silently proceeding. */
        WaitForSingleObject(pi.hProcess, INFINITE);
        DWORD code = 0;
        GetExitCodeProcess(pi.hProcess, &code);
        exit_code = (int)code;
    }
    CloseHandle(pi.hProcess);
    return exit_code;
}
