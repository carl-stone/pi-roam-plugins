# Hydra

Add a Linux machine to Pi Roam and run one command on it. The machine connects back to your Hydra parent over Iroh. Use the usual machine picker, Files and terminals, with the workspace’s existing permissions.

## Pair a machine

Set up the [Hydra parent](https://github.com/rcarmo/pi-roam-plugins/tree/main/tools/hydra) first. Choose a private Iroh relay or opt into Iroh’s public relays and discovery. Neither option needs a published port on Pi or the remote machine. Use matching Linux release archives. The remote host needs systemd 250 or later, a root shell, curl or wget, tar and sha256sum. The installer supports x86-64 and ARM64, not 32-bit ARM.

![Hydra machine settings with the Create installation command button](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/hydra-pairing.png)

1. As a Pi owner, create a **Hydra machine** in the workspace that should have access. Give it a name.
2. In its settings, choose **Create installation command** and copy the command. Keep it private. Anyone with an unused command can claim this machine for ten minutes. Creating another command replaces the unused one.
3. Run it as root on the remote host. The installer checks the archive against the checksum in the command, installs both programs and starts the service. Wait for the installer to confirm that the parent accepted the pairing.

Hydra runs commands as `pi-hydra`, not root. The `pi-hydra-link` account holds the machine’s identity. Neither account needs an SSH login. Give the execution account access only to the project folders it needs.

## Remove a machine

Deleting the machine in Pi removes its pairing. That does not delete remote files or uninstall the service. Stop retries on the remote host with `systemctl disable --now pi-hydra.service pi-hydra-env.socket`. For a managed installation, follow the [upgrade, rollback and removal instructions](https://github.com/rcarmo/pi-roam-plugins/blob/main/tools/hydra/installation.md). The installer refuses to take over unmanaged preview accounts.

Iroh tries to move the encrypted connection to a direct path when UDP works. Otherwise it carries the traffic through the relay. You can still choose a direct IPv4 address on a private network. Hydra does not provide general port forwarding.

## Installation

```sh
pi-roam plugin install git:github.com/rcarmo/pi-roam-plugins --yes
pi-roam plugin on rcarmo.hydra
```
