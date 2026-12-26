# Install and maintain a Hydra machine

Use the native archive for the plugin version and the remote architecture. Wait for the matching release or use a verified build mirrored by your Pi operator. Run the pairing command from Pi Roam as root on the remote Linux host. It checks the archive against the hash in the command, extracts it into a temporary directory, and passes the invitation to `install.sh` on stdin. Treat the command as a secret. Keep it out of shell history, shell traces and support logs.

## Host requirements

- Linux x86-64 or ARM64, a running systemd system manager version 250 or later, and executable storage for the temporary bundle.
- Standard GNU/Linux utilities: coreutils, `awk`, glibc `getent`, util-linux `flock` and `runuser`, and shadow-utils `groupadd` and `useradd`. The pairing command also needs `curl` or `wget`, `sha256sum` and `tar`.
- Root-owned system directories at `/usr/local/lib`, `/var/lib`, `/etc/systemd/system` and `/run`. The installer rejects symlinks or group- or world-writable ancestors at these destinations. It does not install missing dependencies or change the firewall.
- Outbound connectivity for the selected route. The agent uses an ephemeral UDP port. The installer does not require opening an inbound firewall port on the remote.

The bundle installer checks the native executable headers, runs version probes, and requires the packaged `pi-env` version 1.12.0. Its input is one line containing the parent key, route, machine slot and invitation. Use `public` or `auto` for public relays, an HTTPS relay origin with or without the `auto+` prefix for private relays, or a reachable IPv4 address and port for direct mode. A relay route can end with a comma and an alternative client HTTPS origin. See [route selection](README.md#choose-how-the-machine-finds-the-parent). Loopback HTTP is for local tests. Relay origins cannot contain credentials, paths, queries or fragments.

The installer creates two locked local system accounts. `pi-hydra-link` holds the link identity and invitation in `/var/lib/pi-hydra-link`. `pi-hydra` owns `/var/lib/pi-hydra` and runs pi-env commands. The pi-env listener is a local Unix socket accessible to the link account. The pi-env account can access resources permitted to that Unix user; enrol only hosts where that access is acceptable.

## Retry enrolment

If the installer says pairing was not confirmed, inspect `journalctl -u pi-hydra.service` and check the route. An activated service stays installed and retries. Run a fresh command from Pi Roam for the same parent and slot if the invitation has expired or been replaced, or after the owner revokes the pairing. A new invitation restarts the link and requires a new acknowledgement. Rerunning an acknowledged command does not test the current link. The installer refuses a different parent or slot and will not replace a retained key it finds missing or inconsistent after enrolment.

## Change the route

Choose the new route when generating a fresh invitation for the same parent and machine. To change the route of a paired host, first revoke its pairing in Pi. If the command uses a new release, upgrade from the verified bundle before running the command. The installer keeps the remote identity and work. Pi's pin and the parent's acknowledgement decide whether pairing succeeds; the local receipt only recognises a command used before.

If local service activation fails, the installer tries to restore the previous route, receipt and any pending invitation. After an interruption, the next invocation with a verified installer tries the same recovery before proceeding. A restored invitation can have expired or been replaced at the parent. If the units start but the new link cannot reach the parent, the installer leaves the new route installed and the link retries. Check **Link status**. To return to the former route after activation, use another fresh invitation. The binary `rollback` command does not change the route.

## Upgrade, roll back or uninstall

Download the intended release for the host, authenticate its checksum, and extract it in a trusted root-owned directory. When extracting as root, use `tar --no-same-owner --no-same-permissions -xzf`. From that directory, run one of these commands as root; none takes an invitation:

```sh
sh install.sh upgrade
sh install.sh rollback
sh install.sh uninstall
```

- `upgrade` replaces the selected release and retains the former release. A separate pairing command never replaces an installed release. `rollback` swaps the current and previous releases. Both preserve the boot enablement and running state of the link and socket. The link reconnects, and in-flight channels may fail. Neither command stops accepted pi-env service instances.
- If activation fails, the installer tries to restore the previous release and unit state. If interrupted, the next invocation with a verified installer tries to restore that state before continuing. Activation checks local systemd state; a running service does not establish that the parent is reachable. Check the machine in Pi Roam after maintenance.
- `uninstall` removes the managed units and binaries. Close active pi-env sessions and kept terminals first. It retains both accounts, both homes, and the ownership and enrolment records under `/usr/local/lib/pi-hydra`. A later install for the same parent and slot uses the retained key. To revoke access, remove the machine pairing at the parent as a separate step.

The installer refuses pre-existing Hydra services or accounts it cannot identify as managed, including installs from the earlier preview. It does not adopt them. Back up `/var/lib/pi-hydra-link` and `/var/lib/pi-hydra` with their owners and modes, then arrange a manual migration or enrol a clean host. Do not remove the accounts or homes in response to a conflict message. Restrict access to backups of the link home: it contains the private machine key and may contain a current invitation.

## Validate installer changes

Run `python3 tools/hydra/test-install.py` from an unprivileged checkout. Its fixtures replace account and systemd commands, cover x86-64 and ARM64 preflight and exercise activation failure, interrupted upgrade, route recovery, rollback and uninstall. They do not start a system manager, contact a parent or test terminal survival on a real host.
