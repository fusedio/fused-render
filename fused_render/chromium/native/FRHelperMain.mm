// Entry point of the `Fused Render Helper*.app` bundles: CEF's renderer, GPU,
// utility and plugin processes. LoadInHelper() loads the CEF framework from
// `<helper executable dir>/../../../Chromium Embedded Framework.framework`
// — the engine dir, where the helpers sit beside it — and the process runs
// with the shared app, so the renderer installs the script-message shims.
//
// The macOS sandbox (seatbelt) is entered HERE, in each helper, before the
// framework loads — CEF's recipe (include/wrapper/cef_library_loader.h,
// helper example): CefScopedSandboxContext dlopens
// `../../../Chromium Embedded Framework.framework/Libraries/libcef_sandbox.dylib`
// (same relative layout) and calls cef_sandbox_initialize(argc, argv), which
// reads the policy the browser process sent (`--seatbelt-client=<fd>`) and
// applies it. Nothing is linked into the main process (Python): the browser
// process only has to run with `no_sandbox = false` (FRChromiumEngine.mm).
// A helper launched without a seatbelt policy (GPU, network: their own
// sandbox types decide) gets a no-op context.
#include "include/cef_app.h"
#include "include/cef_sandbox_mac.h"
#include "include/wrapper/cef_library_loader.h"

#include "FRCefApp.h"

int main(int argc, char* argv[]) {
  CefScopedSandboxContext sandbox_context;
  if (!sandbox_context.Initialize(argc, argv)) return 1;
  CefScopedLibraryLoader library_loader;
  if (!library_loader.LoadInHelper()) return 1;
  CefMainArgs main_args(argc, argv);
  CefRefPtr<fused::FRCefApp> app(new fused::FRCefApp());
  return CefExecuteProcess(main_args, app, nullptr);
}
