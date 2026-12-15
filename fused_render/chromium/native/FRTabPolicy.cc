#include "FRTabPolicy.h"

#include <algorithm>
#include <atomic>
#include <cctype>
#include <mutex>

#include "include/cef_parser.h"
#include "include/cef_request.h"

namespace fused {

namespace {

std::atomic<int> g_blocked_port{0};
std::mutex g_schemes_lock;
std::vector<std::string> g_blocked_schemes{"file"};

// What a blocked redirect is rewritten to: Chromium refuses a redirect to a
// non-network scheme (ERR_UNSAFE_REDIRECT), so the request fails without
// ever reaching the blocked URL. CEF offers no way to cancel from
// OnResourceRedirect itself.
const char kBlockedRedirect[] = "about:blank";

std::string Lower(std::string s) {
  std::transform(s.begin(), s.end(), s.begin(),
                 [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
  return s;
}

bool AllDigits(const std::string& s) {
  return !s.empty() &&
         std::all_of(s.begin(), s.end(), [](unsigned char c) { return std::isdigit(c) != 0; });
}

bool EndsWith(const std::string& s, const std::string& suffix) {
  return s.size() >= suffix.size() &&
         s.compare(s.size() - suffix.size(), suffix.size(), suffix) == 0;
}

// The port a URL reaches: its own, else the scheme's default; 0 when the
// scheme has none (the URL cannot reach a server port).
int EffectivePort(const std::string& scheme, const std::string& port) {
  if (AllDigits(port) && port.size() <= 5) return std::stoi(port);
  if (scheme == "http" || scheme == "ws") return 80;
  if (scheme == "https" || scheme == "wss") return 443;
  return 0;
}

class TabResourceRequestHandler : public CefResourceRequestHandler {
 public:
  TabResourceRequestHandler() = default;

  ReturnValue OnBeforeResourceLoad(CefRefPtr<CefBrowser> browser,
                                   CefRefPtr<CefFrame> frame,
                                   CefRefPtr<CefRequest> request,
                                   CefRefPtr<CefCallback> callback) override {
    return TabMustBlockURL(request->GetURL().ToString()) ? RV_CANCEL : RV_CONTINUE;
  }

  void OnResourceRedirect(CefRefPtr<CefBrowser> browser,
                          CefRefPtr<CefFrame> frame,
                          CefRefPtr<CefRequest> request,
                          CefRefPtr<CefResponse> response,
                          CefString& new_url) override {
    // A public page answering with a redirect to the app's port.
    if (TabMustBlockURL(new_url.ToString())) new_url = kBlockedRedirect;
  }

  void OnProtocolExecution(CefRefPtr<CefBrowser> browser,
                           CefRefPtr<CefFrame> frame,
                           CefRefPtr<CefRequest> request,
                           bool& allow_os_execution) override {
    // A web page never launches the app's deep links (or anything else's).
    allow_os_execution = false;
  }

 private:
  IMPLEMENT_REFCOUNTING(TabResourceRequestHandler);
};

class TabRequestContextHandler : public CefRequestContextHandler {
 public:
  TabRequestContextHandler() : handler_(new TabResourceRequestHandler()) {}

  CefRefPtr<CefResourceRequestHandler> GetResourceRequestHandler(
      CefRefPtr<CefBrowser> browser,
      CefRefPtr<CefFrame> frame,
      CefRefPtr<CefRequest> request,
      bool is_navigation,
      bool is_download,
      const CefString& request_initiator,
      bool& disable_default_handling) override {
    // Every request of the context, worker ones (no browser, no frame)
    // included; stateless, so one handler serves them all.
    return handler_;
  }

 private:
  CefRefPtr<CefResourceRequestHandler> handler_;
  IMPLEMENT_REFCOUNTING(TabRequestContextHandler);
};

}  // namespace

void SetTabBlockedLoopbackPort(int port) {
  g_blocked_port.store(port > 0 && port < 65536 ? port : 0, std::memory_order_release);
}

int TabBlockedLoopbackPort() {
  return g_blocked_port.load(std::memory_order_acquire);
}

void SetTabBlockedSchemes(const std::vector<std::string>& schemes) {
  std::vector<std::string> lowered;
  for (const std::string& s : schemes) {
    if (!s.empty()) lowered.push_back(Lower(s));
  }
  std::lock_guard<std::mutex> lock(g_schemes_lock);
  g_blocked_schemes = std::move(lowered);
}

std::vector<std::string> TabBlockedSchemes() {
  std::lock_guard<std::mutex> lock(g_schemes_lock);
  return g_blocked_schemes;
}

bool IsLoopbackHost(const std::string& raw) {
  std::string host = Lower(raw);
  while (!host.empty() && host.back() == '.') host.pop_back();  // "localhost."
  if (host.empty()) return false;
  if (host == "localhost" || EndsWith(host, ".localhost")) return true;
  if (host.front() != '[' && host.find(':') != std::string::npos) host = "[" + host + "]";
  if (host.front() == '[') {
    // Canonical IPv6. ::1 and :: (macOS connects to the local host for the
    // unspecified address), IPv4-mapped 127/8 and 0/8 (::ffff:7f00:1, as
    // GURL writes ::ffff:127.0.0.1), and the deprecated IPv4-compatible form.
    if (host == "[::1]" || host == "[::]") return true;
    for (const char* prefix : {"[::ffff:7f", "[::7f", "[::ffff:0:", "[::ffff:127."}) {
      if (host.rfind(prefix, 0) == 0) return true;
    }
    return false;
  }
  // Dotted IPv4 (GURL canonicalises 127.1, 0x7f.1, 2130706433 to it).
  std::vector<std::string> labels;
  size_t start = 0;
  while (true) {
    size_t dot = host.find('.', start);
    labels.push_back(host.substr(start, dot == std::string::npos ? std::string::npos : dot - start));
    if (dot == std::string::npos) break;
    start = dot + 1;
  }
  if (labels.size() != 4) return false;
  for (const std::string& l : labels) {
    if (!AllDigits(l) || l.size() > 3) return false;
  }
  // 127.0.0.0/8, and 0.0.0.0/8 (0.0.0.0 reaches the local host on macOS).
  return labels[0] == "127" || labels[0] == "0";
}

bool TabMustBlockURL(const std::string& url) {
  CefURLParts parts;
  if (!CefParseURL(url, parts)) return false;
  const std::string scheme = Lower(CefString(&parts.scheme).ToString());
  {
    std::lock_guard<std::mutex> lock(g_schemes_lock);
    if (std::find(g_blocked_schemes.begin(), g_blocked_schemes.end(), scheme) !=
        g_blocked_schemes.end()) {
      return true;
    }
  }
  const int blocked = TabBlockedLoopbackPort();
  if (blocked == 0) return false;
  const std::string host = CefString(&parts.host).ToString();
  if (!IsLoopbackHost(host)) return false;
  return EffectivePort(scheme, CefString(&parts.port).ToString()) == blocked;
}

CefRefPtr<CefRequestContextHandler> CreateTabRequestContextHandler() {
  return new TabRequestContextHandler();
}

}  // namespace fused
