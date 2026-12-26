# Hydra

Add a Linux host to Pi Roam’s machine picker. Use it for sessions, agent work, Files and terminals, with the permissions you already set in the workspace. Neither end needs SSH, a VPN, Radius or a published port.

## Before you pair the first machine

Installing the plugin adds the machine type and dashboard. **The Pi operator sets up one parent per Pi.** After that, each remote host needs one installation command.

1. On the Linux server that runs Pi, follow [Set up the parent](https://github.com/rcarmo/pi-roam-plugins/tree/main/tools/hydra). Use the [release](https://github.com/rcarmo/pi-roam-plugins/releases) matching this plugin. If the matching release is not available, wait for it or use your own verified build and distribution mirror.
2. Choose who runs the parent. Pi can supervise a locally installed, checksum-pinned executable, including in a container without systemd. Alternatively, run it under your service manager. Use one supervisor, not both. Keep the parent’s private state on persistent storage.
3. Enable Hydra. On the remote host, check for x86-64 or ARM64 Linux, systemd 250 or later and the [installer prerequisites](https://github.com/rcarmo/pi-roam-plugins/blob/main/tools/hydra/installation.md). You need root for installation, not for daily use.

## Choose how the machines connect

The default setup uses public Iroh relays with rendezvous discovery off. Allow outbound DNS and HTTPS. When UDP works, Iroh can move the encrypted connection to a direct QUIC path. A relayed connection also supports the full machine interface. Hydra does not provide general TCP port forwarding.

- **Relay** carries traffic when a direct path is unavailable. The operator can use a private Iroh relay instead of the public network. In machine settings, **Custom** changes only that machine’s home relay. Enter an HTTPS origin without a path or credentials.
- **Rendezvous discovery** helps a machine find its parent by its pinned identity. The operator can enable signed publication independently of the relay choice. This publishes the parent’s public endpoint ID and relay location, even for a private relay. A machine can opt out of lookup without disabling relay fallback, direct connections or publication for other machines.

Relay operators can observe endpoint IDs, network addresses, timing and traffic volume, but not the command stream. Existing direct IPv4 installations stay direct and still need a reachable parent UDP port.

## Pair a machine

![Hydra settings on a parent with signed discovery enabled](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/hydra-pairing.png)

1. As a Pi owner, create a **Hydra machine** in the intended workspace. Give it a name and check who has access.
2. Choose the connection options, then **Create installation command** and **Copy installation command**. An unused command lets its holder claim this machine for ten minutes. Creating another replaces it.
3. Run the command in a private root shell on the remote host with history and tracing off. Keep it out of chat and logs. The command detects the architecture, checks the archive, installs Hydra and the unmodified `pi-env` daemon, and starts the services.
4. Check **Link status** in machine settings. Both **Connected · Direct** and **Connected · Relay** are valid. Select the machine and a project folder for a session. Run `id -un` in its terminal. You should see `pi-hydra`.

The `pi-hydra-link` account holds the remote identity. Give `pi-hydra` access only to the project folders it needs. Agents also need **Work** on the machine. A reconnect does not replay an interrupted command. Check what finished before trying again.

## Provision with an agent

To automate pairing, give the agent the unpaired Hydra machine and the existing, trusted remote machine to use for installation. The transport must already have root access to the intended Linux systemd host through Pi Roam’s native machine connection, for example an SSH host. Approve the named pair of machines in the Pi owner’s **Inbox**. The installer uses the default relay route with rendezvous lookup off. The invitation stays between the server and the installer.

This path does not create a root login, elevate privileges, or run through Proxmox guest-agent or Portainer exec. Use the private installation command above if there is no suitable machine connection. Ask the agent to read `rcarmo.hydra:hydra-provision` with Pi’s Docs tool for prerequisites and recovery.

For automatic skill discovery, copy `SKILL.md` from the verified release archive or `skills/hydra-provision/SKILL.md` from the plugin. Run this from the project root on the machine where the agent works, after checking for an existing skill:

```sh
install -Dm644 /path/to/SKILL.md .pi/skills/hydra-provision/SKILL.md
```

For all projects on that machine, use `~/.config/pi/skills/hydra-provision/SKILL.md` instead. Enabling Hydra does not write to either skill directory.

## Inspect the link

Choose **Hydra** in the session’s add menu or **Open Hydra dashboard** in the command palette. The pane lists machines you can read in this session. **Offline** means the parent has no live link. **Status unavailable** means Pi could not obtain a report. Opening the pane does not start a remote process.

![Hydra pane showing one connected machine and eight Iroh charts with example data](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/hydra-dashboard.png)

Choose **Hour**, **Day** or **Week** for one-minute, 15-minute or hourly averages. **Day** is the default. Change it under **Your preferences → Hydra**. **Peak** is the highest interval average. Gaps mean no samples. Hover, touch or focus a chart and use the arrow keys to inspect an interval and its last observed path.

The charts show round-trip time, streams, traffic and datagrams in each direction, packets declared lost per second and the congestion window. They measure the Iroh link, not the host’s CPU or RAM. The parent samples every 15 seconds even with the pane closed. A fixed 36,288-byte file per machine keeps history across reconnects and restarts. The pane requests only the selected window.

Agents can open the pane with `rcarmo__hydra__pane__open({})` or request closure with `rcarmo__hydra__pane__close({})`. Neither tool returns chart data or grants access.

## Revoke or replace a machine

A Pi owner with edit access can choose **Revoke pairing** and confirm. This disconnects the host, invalidates the pairing and clears its history. The machine and its workspace permissions remain. To reconnect the same host, issue a fresh command for the same parent and machine. You can choose a different route in the fresh command; the installer keeps the remote identity and restores the former route if local activation fails. Check permissions again before pairing a replacement host.

Deleting the machine in Pi also revokes access. Neither operation uninstalls services or erases remote files. To stop retries on a retired host, run `systemctl disable --now pi-hydra.service pi-hydra-env.socket`. See [upgrade, rollback and removal](https://github.com/rcarmo/pi-roam-plugins/blob/main/tools/hydra/installation.md) for managed installations. The installer will not take over accounts from an unmanaged preview.

## Installation

```sh
pi-roam plugin install git:github.com/rcarmo/pi-roam-plugins --yes
pi-roam plugin on rcarmo.hydra
```
