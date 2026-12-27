"""Offline checks: only the read-only Python classifier sees a fake filesystem."""
import tempfile
import unittest
from pathlib import Path


SCRIPT = Path(__file__).resolve().parents[1] / "site-db-host-bootstrap.sh"
SOURCE = SCRIPT.read_text()
START = "if ! BOOTSTRAP_STATE=$(/usr/bin/python3 -I -S -B -c '\n"
END = '\nprint(bootstrap_state(Path("/")))\n' + "'); then"
PREFIX, REST = SOURCE.split(START)
CLASSIFIER, SHELL = REST.split(END)
NAMESPACE = {}
exec(compile(CLASSIFIER, str(SCRIPT), "exec"), NAMESPACE)
classify = NAMESPACE["bootstrap_state"]


class BootstrapFence(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        for name in ("etc/systemd/system", "usr/lib/systemd/system", "var/lib", "sys/module"):
            (self.root / name).mkdir(parents=True)
        self.write("proc/1/comm", "systemd\n")
        self.write("proc/net/tcp", "sl local_address\n0: 00000000:0016 remote 0A\n")
        self.write("proc/net/tcp6", "sl local_address\n")

    def write(self, name, text=""):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
        return path

    def test_fence_is_before_first_change_and_no_install_on_error(self):
        before = [l.strip() for l in PREFIX.splitlines() if l.strip() and not l.startswith("#")]
        self.assertEqual(before, ["set -euo pipefail", "if (( EUID != 0 )); then",
                                  'echo "ERROR: must run as root" >&2', "exit 1", "fi"])
        gate, installer = SHELL.split("esac", 1)
        self.assertIn("exit 1\nfi", gate)
        self.assertIn("fresh) ;;", gate)
        self.assertIn("initialized)", gate)
        self.assertIn("exit 0 ;;", gate)
        self.assertIn("exit 1 ;;", gate)
        self.assertNotIn('source "$ENV_FILE"', SOURCE)
        self.assertLess(installer.index('mkdir -m 700 "$CONFIG_DIR"'), installer.index("apt-get"))
        self.assertLess(installer.index("ufw status verbose"), installer.index(".bootstrap-complete-v1"))

    def test_fresh_and_prestaged_agent_only(self):
        self.assertEqual(classify(self.root), "fresh")
        self.write("opt/openclaude/site-db-agent/site-db-agent.mjs")
        self.assertEqual(classify(self.root), "fresh")
        self.write("opt/openclaude/openclaude-v5/active")
        self.assertNotEqual(classify(self.root), "fresh")

    def test_existing_services_firewalls_and_dangling_links(self):
        for name in ("etc/openclaude", "etc/systemd/system/openclaude-v5.service",
                     "etc/openclaude-site-db", "var/lib/postgresql", "etc/pgbouncer",
                     "etc/ufw", "etc/firewalld", "etc/iptables", "etc/nftables.conf",
                     "var/lib/docker", "sys/module/nf_tables"):
            with self.subTest(name=name):
                p = self.root / name
                p.symlink_to("absent")
                self.assertNotEqual(classify(self.root), "fresh")
                p.unlink()
        self.write("proc/net/ip_tables_names", "filter\n")
        self.assertNotEqual(classify(self.root), "fresh")

    def test_business_listener_and_missing_observation(self):
        for port in (5432, 6432, 18990, 443, 18790):
            self.write("proc/net/tcp6", f"sl local_address\n0: 0:{port:04X} remote 0A\n")
            self.assertNotEqual(classify(self.root), "fresh")
        (self.root / "proc/net/tcp6").unlink()
        with self.assertRaises(FileNotFoundError):
            classify(self.root)

    def test_completed_rerun_is_noop_and_partial_install_cannot_proceed(self):
        self.write("etc/openclaude-site-db/agent.env", "not shell input")
        self.assertNotEqual(classify(self.root), "fresh")
        self.write("etc/openclaude-site-db/.bootstrap-complete-v1")
        with self.assertRaises(FileNotFoundError):
            classify(self.root)
        self.write("etc/systemd/system/openclaude-site-db-agent.service")
        self.write("etc/postgresql/16/main/conf.d/99-openclaude-site-db.conf")
        self.write("etc/pgbouncer/pgbouncer.ini")
        self.assertEqual(classify(self.root), "initialized")


if __name__ == "__main__":
    unittest.main()
