"""Synthetic transport tests; no credentials, network or live installer."""
import importlib.util
import io
import os
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from pathlib import Path


def load(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(f"handoff-{name}.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


ssh = load("ssh")
portainer = load("portainer")


def stdin(data):
    return io.TextIOWrapper(io.BytesIO(data), encoding="utf-8")


class Handoffs(unittest.TestCase):
    def test_password_askpass_uses_the_running_interpreter_under_clean_path(self):
        with tempfile.TemporaryDirectory() as tmp:
            password = Path(tmp) / "password"
            password.write_bytes(b"fixture SSH login\n")
            password.chmod(0o600)
            argv = ["handoff-ssh.py", "--host", "example.test", "--user", "worker",
                    "--known-hosts", "/etc/ssh/ssh_known_hosts", "--password-file", str(password)]

            def dispatch(_args, block, sudo_password, env):
                self.assertEqual(block, b"fixture install\n")
                self.assertIsNone(sudo_password)
                self.assertEqual(env["PATH"], "/usr/bin:/bin")
                self.assertEqual(subprocess.check_output([env["SSH_ASKPASS"]], env=env), b"fixture SSH login\n")
                return 0

            with patch.object(sys, "argv", argv), patch.object(sys, "stdin", stdin(b"fixture install\n")), \
                    patch.object(ssh, "dispatch", dispatch), patch.dict(os.environ, {}, clear=True):
                self.assertEqual(ssh.main(), 0)

    def test_sudo_separates_password_and_installer(self):
        child = """
import os, sys
os.write(1,b'hydra-sudo-pass'); os.write(1,b'word-v1:')
assert sys.stdin.buffer.readline() == b'fixture sudo\\n'
os.write(1,b'hydra-ssh-root-'); os.write(1,b'ready-v1\\n')
assert sys.stdin.buffer.read() == b'fixture install\\n'
os.write(1,b'ignored output\\n')
"""
        with subprocess.Popen([sys.executable, "-c", child], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as proc:
            self.assertTrue(ssh.transfer(proc, b"fixture install\n", b"fixture sudo", seconds=5))

    def test_no_installer_without_root_readiness(self):
        child = "import sys; sys.exit(1)"
        with subprocess.Popen([sys.executable, "-c", child], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as proc:
            self.assertFalse(ssh.transfer(proc, b"fixture install\n", None, seconds=5))

    def test_portainer_runs_one_fixed_container_exec_and_checks_exit(self):
        calls = []
        container = "b" * 64
        exec_id = "c" * 64
        block = b"fixture install\n"

        def request(path, data=None, read_json=True):
            calls.append((path, data, read_json))
            return {"Id": exec_id, "Running": False, "ExitCode": 0}

        self.assertTrue(portainer.run(request, container, block))
        self.assertEqual(calls, [
            (f"/containers/{container}/exec", {"AttachStdout": False, "AttachStderr": False, "Tty": False,
                                                "Cmd": ["/bin/sh", "-c", block.decode()]}, True),
            (f"/exec/{exec_id}/start", {"Detach": False, "Tty": False}, False),
            (f"/exec/{exec_id}/json", None, True),
        ])
        calls.clear()
        self.assertFalse(portainer.run(request, container, b"a" * 2049))
        self.assertFalse(portainer.run(request, "a-short-prefix", block))
        self.assertFalse(calls)

    def test_portainer_requires_https_and_no_url_secrets(self):
        for url in ("http://example.test", "https://token@example.test", "https://example.test/?token=key"):
            with self.assertRaises(ValueError):
                portainer.base_url(url)


if __name__ == "__main__":
    unittest.main()
