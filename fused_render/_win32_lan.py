"""Windows half of `lan_doctor`: which addresses this computer holds, where the
default route goes, and whether Defender Firewall stands between a phone and
the listener.

Asked of PowerShell's NetTCPIP / NetSecurity cmdlets and read back as JSON,
not scraped from `ipconfig` or `netsh`: those print in the display language
("IPv4-Adresse", "Status EIN"), and a parser that only works on an English
Windows is a bug report from every other country. The cmdlets ship with
Windows 8 and later.

The commands are argv lists (no shell). The parsers are pure and tested on
Linux against captured output; `lan_doctor` runs the commands through its own
`_run` and caches the answers.
"""
from __future__ import annotations

import ipaddress
import json
import os

#: PowerShell takes a second or two cold (it loads the module); the callers cache.
TIMEOUT_S = 8.0

#: Adapter aliases that are tunnels, by how the common VPN clients name theirs.
TUNNEL_PREFIXES = ("tailscale", "wireguard", "openvpn", "nordlynx", "protonvpn", "zerotier", "cloudflare warp",
                   "cisco anyconnect", "globalprotect", "fortinet", "vpn")
#: Hyper-V / WSL / VM host adapters: private addresses a phone cannot dial.
VIRTUAL_PREFIXES = ("vethernet", "vmware", "virtualbox", "hyper-v", "bluetooth", "loopback", "npcap")

_NET_SCRIPT = (
    "$ErrorActionPreference='SilentlyContinue';"
    "$a=@(Get-NetIPAddress -AddressFamily IPv4 | Select-Object InterfaceAlias,IPAddress,PrefixLength);"
    "$r=@(Get-NetRoute -DestinationPrefix '0.0.0.0/0' | Sort-Object {$_.RouteMetric+$_.InterfaceMetric} |"
    " Select-Object -First 1 InterfaceAlias);"
    "@{addrs=$a;route=$r} | ConvertTo-Json -Depth 4 -Compress"
)
_FIREWALL_SCRIPT = (
    "$ErrorActionPreference='SilentlyContinue';"
    "$p=@(Get-NetFirewallProfile | Select-Object Name,@{n='Enabled';e={[bool]$_.Enabled}},"
    "@{n='AllowInboundRules';e={[string]$_.AllowInboundRules}});"
    "$c=@(Get-NetConnectionProfile | ForEach-Object {[string]$_.NetworkCategory});"
    "$b=@(Get-NetFirewallRule -Direction Inbound -Enabled True -Action Block |"
    " Get-NetFirewallApplicationFilter | ForEach-Object {$_.Program});"
    "@{profiles=$p;active=$c;blocked=$b} | ConvertTo-Json -Depth 4 -Compress"
)


def powershell_exe(env=None) -> str:
    env = os.environ if env is None else env
    root = env.get("SystemRoot") or env.get("SYSTEMROOT") or r"C:\Windows"
    return root.rstrip("\\/") + r"\System32\WindowsPowerShell\v1.0\powershell.exe"


def _argv(script: str, env=None) -> list[str]:
    return [powershell_exe(env), "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script]


def net_argv(env=None) -> list[str]:
    return _argv(_NET_SCRIPT, env)


def firewall_argv(env=None) -> list[str]:
    return _argv(_FIREWALL_SCRIPT, env)


def _load(text: str | None) -> dict:
    try:
        data = json.loads((text or "").strip().lstrip("\ufeff") or "{}")
    except ValueError:
        return {}
    return data if isinstance(data, dict) else {}


def _rows(value) -> list:
    """ConvertTo-Json writes a one-element array as the bare element."""
    if value is None:
        return []
    return value if isinstance(value, list) else [value]


def parse_net(text: str | None) -> dict:
    """`{"addrs": [(alias, ip, prefix_len)], "route": alias or None}` from
    `net_argv`'s output. Unreadable output is the empty answer."""
    data = _load(text)
    addrs = []
    for row in _rows(data.get("addrs")):
        if not isinstance(row, dict):
            continue
        alias, ip = row.get("InterfaceAlias"), row.get("IPAddress")
        try:
            prefix = int(row.get("PrefixLength"))
            ipaddress.IPv4Address(ip)
        except (TypeError, ValueError):
            continue
        if isinstance(alias, str) and alias:
            addrs.append((alias, ip, prefix))
    route = None
    for row in _rows(data.get("route")):
        if isinstance(row, dict) and isinstance(row.get("InterfaceAlias"), str):
            route = row["InterfaceAlias"]
            break
    return {"addrs": addrs, "route": route}


#: `Get-NetConnectionProfile`'s NetworkCategory -> the firewall profile it selects.
_CATEGORY_PROFILE = {"public": "public", "private": "private", "domainauthenticated": "domain", "0": "public",
                     "1": "private", "2": "domain"}


def parse_firewall(text: str | None, exe: str, env=None) -> dict | None:
    """`lan_doctor.firewall`'s dict (`kind: "windows"`) from `firewall_argv`'s
    output, or None when it could not be read (unknown, never a warning).

    `on`: a firewall profile in use by a connected network is enabled (with no
    connected network known, any profile). `block_all`: that profile blocks
    every inbound connection, allow rules included ("Block all incoming").
    `blocked`: an enabled inbound Block rule names this program — what Windows
    writes when the "allow access?" prompt is dismissed."""
    data = _load(text)
    profiles = [p for p in _rows(data.get("profiles")) if isinstance(p, dict) and p.get("Name")]
    if not profiles:
        return None
    active = {_CATEGORY_PROFILE.get(str(c).strip().lower()) for c in _rows(data.get("active"))} - {None}
    used = [p for p in profiles if str(p["Name"]).lower() in active] or profiles
    on = any(bool(p.get("Enabled")) for p in used)
    block_all = any(bool(p.get("Enabled")) and str(p.get("AllowInboundRules")).strip().lower() in ("false", "0")
                    for p in used)
    env = os.environ if env is None else env

    def norm(path: str) -> str:
        for name in ("SystemRoot", "ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA", "USERPROFILE"):
            value = env.get(name)
            if value:
                path = path.replace(f"%{name}%", value).replace(f"%{name.upper()}%", value)
        return path.replace("/", "\\").rstrip("\\").lower()

    mine = norm(exe)
    blocked = any(isinstance(p, str) and norm(p) == mine for p in _rows(data.get("blocked")))
    return {"kind": "windows", "on": on, "block_all": block_all, "stealth": False, "blocked": on and blocked}
