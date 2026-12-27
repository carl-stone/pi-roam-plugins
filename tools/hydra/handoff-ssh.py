#!/usr/bin/env python3
"""Send a Hydra setup block to one pinned SSH target over private stdin."""

import argparse
import os
import re
import selectors
import shlex
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path


MAX_BLOCK = 65_536
WAIT_SECONDS = 180
SUDO = b"hydra-sudo-password-v1:"
READY = b"hydra-ssh-root-ready-v1\n"


def secret(path):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as file:
        info = os.fstat(file.fileno())
        if not (stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and stat.S_IMODE(info.st_mode) == 0o600):
            raise ValueError("unsafe credential file")
        value = file.read(4097).removesuffix(b"\n")
    if not value or len(value) > 4096 or any(ch in value for ch in (b"\n", b"\r", b"\0")):
        raise ValueError("invalid credential")
    return value


def ssh_argv(args):
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", args.host):
        raise ValueError("invalid host")
    if not re.fullmatch(r"[a-z_][a-z0-9_-]*", args.user):
        raise ValueError("invalid login")
    known_hosts = Path(args.known_hosts)
    if not known_hosts.is_absolute() or not re.fullmatch(r"/[A-Za-z0-9._/-]+", str(known_hosts)):
        raise ValueError("known-hosts file must have an absolute path without spaces")
    root = "[ \"$(id -u)\" = 0 ] || exit 1; printf '%s\\n' hydra-ssh-root-ready-v1; exec /bin/sh -s"
    shell = f"/bin/sh -c {shlex.quote(root)}"
    if args.sudo:
        shell = f"/usr/bin/sudo -S -p '{SUDO.decode()}' -- {shell}"
    return [
        "/usr/bin/ssh", "-F", "/dev/null", "-T", "-p", str(args.port),
        "-o", "StrictHostKeyChecking=yes", "-o", f"UserKnownHostsFile={known_hosts}",
        "-o", "GlobalKnownHostsFile=/dev/null", "-o", "ConnectTimeout=12",
        "-o", "NumberOfPasswordPrompts=1", "-o", "ServerAliveInterval=20",
        "-o", "ServerAliveCountMax=2", "-o", "ForwardAgent=no", "-o", "ClearAllForwardings=yes",
        *(["-o", "PreferredAuthentications=password"] if args.password_file else ["-o", "BatchMode=yes"]),
        "-l", args.user, "--", args.host, shell,
    ]


def transfer(proc, block, sudo_password, seconds=WAIT_SECONDS):
    deadline = time.monotonic() + seconds
    pending = b""
    attempted_sudo = False
    handed_off = False
    with selectors.DefaultSelector() as selector:
        selector.register(proc.stdout, selectors.EVENT_READ)
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not selector.select(remaining):
                return False
            chunk = os.read(proc.stdout.fileno(), 4096)
            if not chunk:
                return handed_off and proc.wait(timeout=max(0.01, remaining)) == 0
            if handed_off:
                continue  # Discard target output, including an installer that echoes its own input.
            pending += chunk
            if SUDO in pending:
                if attempted_sudo or sudo_password is None:
                    return False
                proc.stdin.write(sudo_password + b"\n")
                proc.stdin.flush()
                attempted_sudo = True
                pending = pending.split(SUDO, 1)[1]
            if READY in pending:
                proc.stdin.write(block)
                proc.stdin.flush()
                proc.stdin.close()
                handed_off = True
                pending = b""
            elif len(pending) > 16_384:
                return False


def main():
    # OpenSSH's askpass child inherits only the secret-file name. Its stdout goes to SSH.
    if "HYDRA_ASKPASS_FILE" in os.environ:
        sys.stdout.buffer.write(secret(os.environ["HYDRA_ASKPASS_FILE"]) + b"\n")
        return 0
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", required=True)
    parser.add_argument("--user", required=True)
    parser.add_argument("--port", type=int, default=22, metavar="PORT")
    parser.add_argument("--known-hosts", required=True)
    parser.add_argument("--password-file")
    parser.add_argument("--sudo", action="store_true")
    parser.add_argument("--sudo-password-file")
    args = parser.parse_args()
    if not 1 <= args.port <= 65535 or (args.sudo_password_file and not args.sudo):
        return 1
    block = sys.stdin.buffer.read(MAX_BLOCK + 1)
    if not block or len(block) > MAX_BLOCK:
        return 1
    sudo_password = secret(args.sudo_password_file) if args.sudo_password_file else None
    env = {"PATH": "/usr/bin:/bin", "LC_ALL": "C"}
    if not args.password_file:
        return dispatch(args, block, sudo_password, env)
    with tempfile.TemporaryDirectory(prefix="hydra-askpass-") as temp:
        # OpenSSH executes askpass without arguments that select an interpreter.
        # Invoke this exact Python, even if python3 is absent from the clean PATH.
        wrapper = Path(temp) / "askpass"
        wrapper.write_text(f"#!/bin/sh\nexec {shlex.quote(sys.executable)} {shlex.quote(str(Path(__file__).resolve()))}\n")
        wrapper.chmod(0o700)
        env.update(
            HYDRA_ASKPASS_FILE=os.path.abspath(args.password_file),
            SSH_ASKPASS=str(wrapper),
            SSH_ASKPASS_REQUIRE="force",
            DISPLAY=":hydra",
        )
        return dispatch(args, block, sudo_password, env)


def dispatch(args, block, sudo_password, env):
    with subprocess.Popen(ssh_argv(args), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.STDOUT, env=env) as proc:
        try:
            return 0 if transfer(proc, block, sudo_password) else 1
        finally:
            if proc.poll() is None:
                proc.kill()


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, subprocess.SubprocessError):
        sys.exit(1)
