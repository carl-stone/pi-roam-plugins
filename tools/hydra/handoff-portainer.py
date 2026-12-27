#!/usr/bin/env python3
"""Send the Hydra setup block through one configured Portainer Docker exec."""

import argparse
import json
import os
import re
import stat
import sys
import urllib.error
import urllib.parse
import urllib.request


LIMIT = 2048


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def load_token(path):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as file:
        info = os.fstat(file.fileno())
        if not (stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and stat.S_IMODE(info.st_mode) == 0o600):
            raise ValueError("unsafe token file")
        value = file.read(4097).removesuffix(b"\n")
    if not re.fullmatch(rb"[\x21-\x7e]{1,4096}", value):
        raise ValueError("invalid token")
    return value.decode("ascii")


def base_url(value):
    base = urllib.parse.urlsplit(value)
    if (base.scheme != "https" or not base.hostname or base.username is not None or base.password is not None
            or base.query or base.fragment or not re.fullmatch(r"[A-Za-z0-9./_-]*", base.path)):
        raise ValueError("Portainer requires a credential-free HTTPS base URL")
    return base.geturl().rstrip("/")


def run(request, container, block):
    if not re.fullmatch(r"[a-f0-9]{64}", container) or len(block) > LIMIT or not block or b"\x00" in block:
        return False
    answer = request(f"/containers/{container}/exec", {
        "AttachStdout": False, "AttachStderr": False, "Tty": False,
        "Cmd": ["/bin/sh", "-c", block.decode("utf-8")],
    })
    exec_id = answer.get("Id", "")
    if not isinstance(exec_id, str) or not re.fullmatch(r"[a-f0-9]{64}", exec_id):
        return False
    request(f"/exec/{exec_id}/start", {"Detach": False, "Tty": False}, read_json=False)
    final = request(f"/exec/{exec_id}/json")
    return final.get("Running") is False and type(final.get("ExitCode")) is int and final["ExitCode"] == 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", required=True)
    parser.add_argument("--endpoint", type=int, required=True)
    parser.add_argument("--container", required=True)
    parser.add_argument("--token-file", required=True)
    args = parser.parse_args()
    if args.endpoint < 1:
        return 1
    base = base_url(args.url) + f"/api/endpoints/{args.endpoint}/docker"
    token = load_token(args.token_file)
    opener = urllib.request.build_opener(NoRedirect(), urllib.request.ProxyHandler({}))

    def request(path, data=None, read_json=True):
        req = urllib.request.Request(base + path, headers={"X-API-Key": token, "Content-Type": "application/json"},
                                     data=None if data is None else json.dumps(data).encode("utf-8"))
        with opener.open(req, timeout=160) as resp:
            if not read_json:
                return {}
            body = resp.read(65_537)
            if len(body) > 65_536:
                raise ValueError("oversized response")
            value = json.loads(body)
            if not isinstance(value, dict):
                raise ValueError("response is not an object")
            return value

    return 0 if run(request, args.container, sys.stdin.buffer.read(LIMIT + 1)) else 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, UnicodeError, urllib.error.URLError):
        sys.exit(1)
