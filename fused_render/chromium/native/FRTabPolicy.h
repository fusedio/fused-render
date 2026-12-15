// What a web tab (FRChromiumView's web-tab mode, FRChromiumView.h) may not
// load: the app's own server on a loopback host, and the schemes the app
// names. Plain C++ (no Cocoa), so it compiles anywhere CEF's headers do.
//
// Enforced in two places that both call TabMustBlockURL: the view's
// OnBeforeBrowse (navigations, UI thread) and the resource-request handler
// every tab request context is created with (every request a tab's pages
// make — subresources, fetch/XHR, redirects, service and shared workers —
// on the IO thread). The rules are process-wide, set by FRChromiumEngine
// from the main thread and read on any thread.
#pragma once

#include <string>
#include <vector>

#include "include/cef_request_context_handler.h"
#include "include/cef_resource_request_handler.h"

namespace fused {

// The app server's port: a web tab's request to a loopback host
// (127.0.0.0/8, 0.0.0.0, localhost and *.localhost, [::1], [::], IPv4-mapped
// loopback) on this port is cancelled. 0 (the default) blocks no port.
void SetTabBlockedLoopbackPort(int port);
int TabBlockedLoopbackPort();

// Schemes a web tab may not request at all, lower case ("file", the app's
// deep-link scheme). Default: {"file"}.
void SetTabBlockedSchemes(const std::vector<std::string>& schemes);
std::vector<std::string> TabBlockedSchemes();

// `host` as CefParseURL returns it (canonical: lower case, IPv4 dotted,
// IPv6 in brackets and compressed). Exposed for the policy's own checks.
bool IsLoopbackHost(const std::string& host);

// True when a web tab must not request `url` under the current rules. A URL
// CefParseURL cannot parse is allowed (Chromium refuses it on its own).
bool TabMustBlockURL(const std::string& url);

// The handler every tab request context is created with: applies
// TabMustBlockURL to every request and redirect in that context, and never
// hands a URL to the OS's protocol handlers (CEF's default; made explicit).
CefRefPtr<CefRequestContextHandler> CreateTabRequestContextHandler();

}  // namespace fused
