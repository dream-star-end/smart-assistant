"""Exercise the real commercial unit files without starting or reloading systemd."""
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
NAME = "openclaude-v5-egress@"
DEPLOY = ROOT / "deploy/v5"


class CommercialEgressBoot(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.units = self.base / "units"
        self.units.mkdir()
        for kind in ("socket", "service"):
            shutil.copy(DEPLOY / (NAME + "." + kind), self.units)
        # Reproduce late network + Docker in a private boot graph. Deliberately
        # exclude the machine's real units, credentials, generators and drop-ins.
        for dep in ("sysinit", "shutdown", "sockets", "local-fs", "paths", "timers", "slices", "swap"):
            (self.units / (dep + ".target")).write_text("[Unit]\nDefaultDependencies=no\n")
        (self.units / "basic.target").write_text("[Unit]\nDefaultDependencies=no\nRequires=sockets.target\nAfter=sockets.target\n")
        (self.units / "network.target").write_text("[Unit]\nAfter=basic.target\n")
        (self.units / "containerd.service").write_text("[Service]\nExecStart=/bin/true\n")
        (self.units / "docker.service").write_text("[Unit]\nRequires=containerd.service\nAfter=containerd.service\n[Service]\nExecStart=/bin/true\n")
        for name in ("postgresql", "redis-server"):
            (self.units / (name + ".service")).write_text("[Service]\nExecStart=/bin/true\n")
        self.sock = self.units / (NAME + ".socket")
        self.svc = self.units / (NAME + ".service")
        self.svc.write_text(self.svc.read_text().replace("/usr/bin/node ", "/bin/true "))

    def verify(self, slot):
        (self.units / "multi-user.target").write_text(
            "[Unit]\nRequires=basic.target docker.service network.target " + NAME + slot + ".service\n"
        )
        (self.units / "sockets.target").write_text(
            "[Unit]\nDefaultDependencies=no\nWants=" + NAME + slot + ".socket\n"
        )
        return subprocess.run(
            ["systemd-analyze", "verify", "--generators=no", "--man=no",
             "multi-user.target"],
            env={**os.environ, "SYSTEMD_UNIT_PATH": str(self.units), "LC_ALL": "C"},
            capture_output=True, text=True, check=False,
        )

    def test_boot_order(self):
        fresh = self.sock.read_text()
        self.assertIn("FreeBind=yes", fresh)
        self.assertIn("ReusePort=yes", fresh)
        self.assertIn("WantedBy=sockets.target", fresh)
        self.assertIn("Service=" + NAME + "%i.service", fresh)
        self.assertIn("Requires=" + NAME + "%i.socket", self.svc.read_text())
        for slot in "AB":
            with self.subTest(slot=slot):
                self.sock.write_text(fresh.replace("[Unit]", "[Unit]\nAfter=network.target docker.service\nWants=docker.service"))
                bad = self.verify(slot)
                self.assertIn("ordering cycle", bad.stderr.lower(), bad.stderr)
                self.sock.write_text(fresh)
                good = self.verify(slot)
                self.assertNotIn("ordering cycle", good.stderr.lower(), good.stderr)
                self.assertEqual(good.returncode, 0, good.stderr)

    def test_network_is_owned_by_service(self):
        self.assertNotIn("docker.service", self.sock.read_text().split("[Unit]")[1])
        self.assertRegex(self.svc.read_text(), r"(?m)^Wants=.*\bdocker\.service\b")
        self.assertRegex(self.svc.read_text(), r"(?m)^After=.*\bdocker\.service\b")


    def test_install_and_upgrade(self):
        # Redirect the real installer to a private etc. Never touch the host
        # manager, networking, sysctls or running services.
        etc = self.base / "etc"
        units = etc / "systemd/system"
        units.mkdir(parents=True)
        (etc / "sysctl.d").mkdir()
        script = (ROOT / "scripts/v5-egress-slots.sh").read_text()
        script = script.replace("/etc/systemd/system/", str(units) + "/").replace("/etc/sysctl.d/", str(etc / "sysctl.d") + "/")
        stubs = 'systemctl() { echo "ctl:$*"; }; sysctl() { echo 1; };\n'

        def install():
            out = subprocess.run(["bash", "-s", "--", "install", str(ROOT)], input=stubs + script,
                                 text=True, check=True, capture_output=True)
            return [line for line in out.stdout.splitlines() if line.startswith("ctl:")]

        self.assertEqual(install(), ["ctl:daemon-reload"])
        self.assertEqual(install(), [])
        installed = units / self.sock.name
        installed.write_text(installed.read_text().replace("[Unit]", "[Unit]\nAfter=docker.service"))
        self.assertEqual(install(), ["ctl:daemon-reload"])
        self.assertEqual(installed.read_bytes(), self.sock.read_bytes())
        self.assertEqual((units / self.svc.name).read_bytes(), (DEPLOY / self.svc.name).read_bytes())

    def test_monitor_boot_drift(self):
        source = (ROOT / "scripts/v5-monitor.sh").read_text()
        probe = "check_egress_service() {" + source.split("check_egress_service() {", 1)[1].split("\n}", 1)[0] + "\n}"
        stub = """
record() { echo "$1:$2"; }
systemctl() {
  case "$1:$2" in
    is-active:openclaude-v5-egress) echo inactive; return 3 ;;
    is-active:openclaude-v5-egress@"$fixture_slot".*) echo active ;;
    is-active:*) echo "$spare";;
    is-enabled:openclaude-v5-egress@"$fixture_slot".*) echo enabled ;;
    is-enabled:*) echo "$enabled";;
    show:*) echo "$fixture_after";;
    *) return 2 ;;
  esac
}
"""
        for slot in "AB":
            for spare, enabled, after, expect in [
                ("inactive", "disabled", "sysinit.target", "ok"),
                ("active", "disabled", "sysinit.target", "bad"),
                ("inactive", "enabled", "sysinit.target", "bad"),
                ("inactive", "disabled", "sysinit.target docker.service", "bad"),
                ("inactive", "disabled", "network.target", "bad"),
                ("inactive", "disabled", "", "bad"),
            ]:
                with self.subTest(slot=slot, spare=spare, enabled=enabled, after=after):
                    result = subprocess.run(["bash", "-c", stub + probe + "\ncheck_egress_service"],
                                            env=dict(os.environ, fixture_slot=slot, spare=spare, enabled=enabled, fixture_after=after),
                                            capture_output=True, text=True, check=True)
                    self.assertEqual(result.stdout.strip(), "svc_egress:" + expect)


if __name__ == "__main__":
    unittest.main()
