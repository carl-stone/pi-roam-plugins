# Hydra

Add a Linux machine to Pi Roam and run one command on it. The machine connects back to your Hydra parent over Iroh. Use the usual machine picker, Files and terminals, with the workspace’s existing permissions.

## Pair a machine

Set up the [Hydra parent](https://github.com/rcarmo/pi-roam-plugins/tree/main/tools/hydra) first. New setups use public Iroh relays by default. You can use a private relay instead. Choose separately whether the parent publishes a signed rendezvous record. Neither option needs a published port on Pi or the remote machine. Use matching Linux release archives. The remote host needs systemd 250 or later, a root shell, curl or wget, tar and sha256sum. The installer supports x86-64 and ARM64, not 32-bit ARM.

![Hydra machine settings with the Create installation command button](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/hydra-pairing.png)

1. As a Pi owner, create a **Hydra machine** in the workspace that should have access. Give it a name.
2. In its settings, choose **Relay**. **Custom** sets the machine’s home relay, not the parent’s. **Rendezvous discovery** lets the machine look up the parent’s signed record if the parent publishes one. Switching it off does not disable relay fallback or stop the parent publishing for other machines. Choose **Create installation command**, then **Copy installation command**. Keep it private. Anyone with an unused command can claim this machine for ten minutes. Creating another command replaces the unused one.
3. Run it as root on the remote host. The installer checks the archive against the checksum in the command, installs both programs and starts the service. Wait for the installer to confirm that the parent accepted the pairing.

Hydra runs commands as `pi-hydra`, not root. The `pi-hydra-link` account holds the machine’s identity. Neither account needs an SSH login. Give the execution account access only to the project folders it needs.

## Inspect a connection

**Link status** in machine settings shows whether the machine is waiting for pairing, connecting, connected directly or through a relay, or offline. **Status unavailable** means Pi could not get a path report from the parent. Checking the path does not start a remote process or show relay addresses, keys or pairing details.

Choose **Hydra** in the session’s add menu or **Open Hydra dashboard** in the command palette. The pane lists machines you can read here. It distinguishes a direct connection from a relayed one, an offline machine and a parent that cannot report status. Opening it does not start a shell. Under **Your preferences → Hydra**, choose whether to show the menu entry and which timeframe to open first.

Choose **Hour**, **Day** (the default) or **Week**. Each point averages one minute, 15 minutes or one hour respectively. **Peak** is the highest interval average. Gaps mean no samples. Hover, touch or focus a chart and use the arrow keys to inspect an interval. The path in the tooltip is the last one observed in that interval.

The parent measures round-trip time, streams, traffic and datagrams in each direction, packets declared lost per second and the congestion window. These describe the encrypted link, not CPU or memory on the remote host. The parent samples every 15 seconds, even with the pane closed. History survives reconnects and parent restarts. Revoking the pairing or removing the machine deletes its history.

An agent can open the pane with `rcarmo__hydra__pane__open({})` or request that it close with `rcarmo__hydra__pane__close({})`. Neither returns chart data or grants machine access.

## Provision with an agent

Ask the agent to read `rcarmo.hydra:hydra-provision` with Pi’s Docs tool. It can check prerequisites, explain relay options and verify the connection. Only the owner should handle the pairing command. Never paste it into chat.

For automatic skill discovery, install `SKILL.md` from a verified Hydra archive on the machine where the agent works. From the project root, run this as the project user, substituting the path to the extracted file:

```sh
install -Dm644 /path/to/SKILL.md .pi/skills/hydra-provision/SKILL.md
```

For all projects on that machine, use `~/.config/pi/skills/hydra-provision/SKILL.md` instead. Check for an existing skill before replacing it. The plugin also includes the file at `skills/hydra-provision/SKILL.md`. Enabling Hydra does not change your skill directories.

## Revoke pairing or remove a machine

In a paired machine’s settings, a Pi owner with edit access can choose **Revoke pairing** and confirm. This disconnects the machine, invalidates the pairing and any outstanding installation command, and clears link history. The machine stays in Pi with its existing workspace permissions. To pair it again, create a fresh installation command.

Deleting the machine in Pi removes its pairing. That does not delete remote files or uninstall the service. Stop retries on the remote host with `systemctl disable --now pi-hydra.service pi-hydra-env.socket`. For a managed installation, follow the [upgrade, rollback and removal instructions](https://github.com/rcarmo/pi-roam-plugins/blob/main/tools/hydra/installation.md). The installer refuses to take over unmanaged preview accounts.

Iroh tries to move the encrypted connection to a direct path when UDP works. Otherwise it carries the traffic through the relay. You can still choose a direct IPv4 address on a private network. Hydra does not provide general port forwarding.

## Installation

```sh
pi-roam plugin install git:github.com/rcarmo/pi-roam-plugins --yes
pi-roam plugin on rcarmo.hydra
```
