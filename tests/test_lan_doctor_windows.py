"""lan_doctor on Windows (fused_render/_win32_lan.py): addresses, the default
route and Defender Firewall, read from PowerShell as JSON. The parsers run
here against captured output; the commands themselves run on the Windows CI
job."""
import ipaddress
import json
import sys

import pytest

from fused_render import _platform, _win32_lan, lan_doctor
from fused_render.tunnel import tailscale

# `net_argv` on a laptop with Wi-Fi, WSL's Hyper-V switch and Tailscale up (captured shape;
# a single-element array arrives as a bare object, which is what `route` shows).
NET = json.dumps({
    "addrs": [
        {"InterfaceAlias": "vEthernet (WSL (Hyper-V firewall))", "IPAddress": "172.29.16.1", "PrefixLength": 20},
        {"InterfaceAlias": "Wi-Fi", "IPAddress": "192.168.1.23", "PrefixLength": 24},
        {"InterfaceAlias": "Tailscale", "IPAddress": "100.101.102.103", "PrefixLength": 32},
        {"InterfaceAlias": "Bluetooth Network Connection", "IPAddress": "169.254.12.9", "PrefixLength": 16},
        {"InterfaceAlias": "Loopback Pseudo-Interface 1", "IPAddress": "127.0.0.1", "PrefixLength": 8},
        {"InterfaceAlias": "Broken", "IPAddress": "not-an-ip", "PrefixLength": 24},
    ],
    "route": {"InterfaceAlias": "Wi-Fi"},
})
EXE = r"C:\Users\me\AppData\Local\Programs\Fused Render\python\pythonw.exe"
ENV = {"LOCALAPPDATA": r"C:\Users\me\AppData\Local", "SystemRoot": r"C:\Windows"}


def _fw(profiles, active, blocked=()):
    return json.dumps({"profiles": profiles, "active": active, "blocked": blocked if isinstance(blocked, str) else list(blocked)})


def _profiles(domain=True, private=True, public=True, public_allow="True"):
    return [{"Name": "Domain", "Enabled": domain, "AllowInboundRules": "NotConfigured"},
            {"Name": "Private", "Enabled": private, "AllowInboundRules": "NotConfigured"},
            {"Name": "Public", "Enabled": public, "AllowInboundRules": public_allow}]


def test_parse_net_reads_addresses_and_the_default_route():
    got = _win32_lan.parse_net(NET)
    assert ("Wi-Fi", "192.168.1.23", 24) in got["addrs"]
    assert len(got["addrs"]) == 5            # the malformed row is dropped, not raised on
    assert got["route"] == "Wi-Fi"
    assert _win32_lan.parse_net("\ufeff" + NET)["route"] == "Wi-Fi"   # PowerShell 5 may lead with a BOM
    for junk in (None, "", "Get-NetIPAddress : not recognized", "[]", "null"):
        assert _win32_lan.parse_net(junk) == {"addrs": [], "route": None}


def test_commands_are_argv_for_the_systems_own_powershell():
    for argv in (_win32_lan.net_argv(ENV), _win32_lan.firewall_argv(ENV)):
        assert argv[0] == r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"
        assert "-NoProfile" in argv and "-NonInteractive" in argv and argv[-2] == "-Command"
        assert "ConvertTo-Json" in argv[-1]


@pytest.fixture
def windows(monkeypatch):
    """lan_doctor as on Windows, with PowerShell answering from the captures above."""
    monkeypatch.setattr(_platform, "IS_WINDOWS", True)
    monkeypatch.setattr(lan_doctor, "_is_mac", lambda: False)  # checked first; a Mac runs this too
    answers = {"net": NET, "firewall": _fw(_profiles(), ["Private"])}

    def run(args, timeout=2.0):
        assert args[0].lower().endswith("powershell.exe"), args
        return answers["firewall" if "Get-NetFirewallProfile" in args[-1] else "net"]

    monkeypatch.setattr(lan_doctor, "_run", run)
    lan_doctor.reset_cache()
    yield answers
    lan_doctor.reset_cache()


def test_interfaces_and_networks_on_windows(windows):
    assert lan_doctor.interfaces() == [("vEthernet (WSL (Hyper-V firewall))", "172.29.16.1"), ("Wi-Fi", "192.168.1.23"),
                                       ("Tailscale", "100.101.102.103")]   # loopback and link-local are left out
    nets = dict(lan_doctor.networks())
    assert nets["Wi-Fi"] == ipaddress.ip_network("192.168.1.0/24")
    assert nets["vEthernet (WSL (Hyper-V firewall))"] == ipaddress.ip_network("172.29.16.0/20")
    assert lan_doctor.default_route_interface() == "Wi-Fi"


def test_the_pairing_address_is_the_wifi_one_never_wsl_or_the_vpn(windows, monkeypatch):
    monkeypatch.setattr(lan_doctor, "lan_ip", lambda: "100.101.102.103")  # a VPN owns the default route
    assert lan_doctor.best_ip() == "192.168.1.23"
    assert lan_doctor._is_tunnel("Tailscale") and lan_doctor._is_tunnel("OpenVPN TAP-Windows6")
    assert lan_doctor._is_virtual("vEthernet (WSL)") and lan_doctor._is_virtual("VMware Network Adapter VMnet8")
    assert lan_doctor._is_lan("Wi-Fi") and lan_doctor._is_lan("Ethernet 2")
    assert lan_doctor.lan_ips()[-1] == "100.101.102.103" or lan_doctor.lan_ips()[0] == "100.101.102.103"


def test_a_vpn_default_route_is_warned_about(windows):
    windows["net"] = NET.replace('"route": {"InterfaceAlias": "Wi-Fi"}', '"route": {"InterfaceAlias": "Tailscale"}')
    codes = [w["code"] for w in lan_doctor.warnings(running=True, port=8765, ip="192.168.1.23", fingerprint=None,
                                                    hostname=None)]
    assert "vpn" in codes and "no_lan" not in codes


def test_firewall_is_read_for_the_profile_in_use():
    read = _win32_lan.parse_firewall
    assert read(_fw(_profiles(), ["Private"]), EXE, ENV) == {
        "kind": "windows", "on": True, "block_all": False, "stealth": False, "blocked": False}
    # Off on the profile the connected network uses = off, whatever the others say.
    assert read(_fw(_profiles(private=False), ["Private"]), EXE, ENV)["on"] is False
    # "Block all incoming connections" on the active (Public) profile.
    assert read(_fw(_profiles(public_allow="False"), "Public"), EXE, ENV)["block_all"] is True
    assert read(_fw(_profiles(public_allow="False"), ["Private"]), EXE, ENV)["block_all"] is False
    # NetworkCategory may arrive as its number; no connected network known = any profile counts.
    assert read(_fw(_profiles(public_allow="False"), [0]), EXE, ENV)["block_all"] is True
    assert read(_fw(_profiles(domain=False, private=False), []), EXE, ENV)["on"] is True
    for junk in (None, "", "access denied", "{}"):
        assert read(junk, EXE, ENV) is None   # unknown is never a warning


def test_a_block_rule_naming_this_program_is_reported():
    """What Windows writes when the "allow access?" prompt is dismissed."""
    read = _win32_lan.parse_firewall
    rule = r"%LOCALAPPDATA%\Programs\Fused Render\python\PYTHONW.EXE"
    assert read(_fw(_profiles(), ["Private"], [rule, r"C:\other\app.exe"]), EXE, ENV)["blocked"] is True
    assert read(_fw(_profiles(), ["Private"], EXE), EXE, ENV)["blocked"] is True      # a bare string, not a list
    assert read(_fw(_profiles(), ["Private"], [r"C:\other\app.exe", "Any"]), EXE, ENV)["blocked"] is False
    assert read(_fw(_profiles(private=False), ["Private"], [EXE]), EXE, ENV)["blocked"] is False  # firewall off


def test_the_warning_names_windows_firewall(windows):
    windows["firewall"] = _fw(_profiles(public_allow="False"), ["Public"])
    out = lan_doctor.warnings(running=True, port=8765, ip="192.168.1.23", fingerprint=None, hostname=None)
    fw = [w for w in out if w["code"] == "firewall"]
    assert fw and "Windows" in fw[0]["message"] and "macOS" not in fw[0]["message"]


def test_no_mdns_name_on_windows_so_the_code_carries_the_address(windows):
    assert lan_doctor.local_hostname() is None
    assert lan_doctor.hostname_resolves(None) is None


def test_tailscale_cli_is_found_where_the_windows_installer_puts_it():
    env = {"ProgramFiles": "C:\\Program Files", "ProgramW6432": "C:\\Program Files",
           "ProgramFiles(x86)": "C:\\Program Files (x86)"}
    want = "C:\\Program Files\\Tailscale\\tailscale.exe"
    assert tailscale._windows_cli(env) == [want, "C:\\Program Files (x86)\\Tailscale\\tailscale.exe"]
    assert tailscale._cli(env, which=lambda n: None, exists=lambda p: p == want) == want
    assert tailscale._cli(env, which=lambda n: "on-path", exists=lambda p: True) == "on-path"   # PATH wins
    assert tailscale._cli({}, which=lambda n: None, exists=lambda p: False) is None
    assert tailscale._windows_cli({}) == []


# ------------------------------------------------------------ real Windows ---
@pytest.mark.skipif(sys.platform != "win32", reason="runs the real PowerShell cmdlets")
def test_real_windows_answers():
    lan_doctor.reset_cache()
    try:
        raw = lan_doctor._run(_win32_lan.net_argv(), timeout=60)
        assert raw is not None, "powershell did not run"
        net = _win32_lan.parse_net(raw)
        assert net["addrs"], raw            # every machine has at least its loopback address
        assert all(ipaddress.ip_address(ip) for _a, ip, _p in net["addrs"])
        fw_raw = lan_doctor._run(_win32_lan.firewall_argv(), timeout=120)
        assert fw_raw is not None, "powershell did not run"
        fw = _win32_lan.parse_firewall(fw_raw, sys.executable)
        assert fw is not None and fw["kind"] == "windows" and isinstance(fw["on"], bool), fw_raw
    finally:
        lan_doctor.reset_cache()
