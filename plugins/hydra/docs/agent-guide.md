# Use a Hydra machine

When a person wants to work on a paired Linux host, check the machine and workspace before running anything. Hydra supplies a remote environment to Pi Roam’s usual file and terminal tools.

## Check the target

Inspect `api("pi__things__workspace")` in Code Mode. Use `pi__things__workspace__things({ kind: "rcarmo__hydra__machine" })` to match the machine’s name, ID, home and permissions. You need Work on that machine. If it is hidden, disconnected or inaccessible, stop and ask the owner. Never substitute This device.

Check the selected machine and working folder in the tool you intend to use. Commands run as `pi-hydra` by default, or as the selected existing Linux account bound at installation. Confirm the host and scope before making changes. If Hydra reports too many targets or channels, let existing work finish before retrying.

## Inspect the link in this session

- `rcarmo__hydra__pane__open({})` opens the Hydra dashboard beside this conversation and returns `{ "opened": true }`.
- `rcarmo__hydra__pane__close({})` requests closure of matching dashboard tabs in this session and returns `{ "requested": true }`. It does not confirm that a viewer closed a tab.

The pane shows link status and Iroh history for machines the viewer can read. A person can refresh a card’s current window or open its native machine settings with edit access. Hydra paces repeat requests for the same pane action in the session. If a repeat request is refused, wait before retrying. The pane tools do not return chart data, grant access, navigate to settings, or start or stop a remote process.

## Request owner-approved provisioning

1. Read `rcarmo.hydra:hydra-provision` in Pi Docs. Find the intended unpaired Hydra machine and existing remote machine. The session needs **Work** on both. The owner needs **Pair** on the Hydra machine and **Use** on the transport in this session. Do not grant either permission yourself.
2. Call `rcarmo__hydra__provision__request({ machine, transport, execution_user })` with their Thing IDs. Omit `execution_user` for `pi-hydra` on a fresh install or the retained account. Specify an existing non-root Linux account only at the owner’s direction. This selects the account for daily work; the transport must already be a trusted native root connection to a remote Linux systemd host with pi-env process support. An SSH Machine can provide this. Do not use This device, a Proxmox cluster or a Portainer endpoint ID. Do not change the root account, install a guest agent or escalate privileges.
3. Pi can open the existing transport to bind the review. Ask the Pi owner to check the machines, the transport’s current destination and the execution account, then approve once in **Inbox**. Pi rechecks access; a changed connection needs a new review. Once the remote bootstrap confirms root and verifies the pinned HTTPS archive, the installer gets the private record on stdin. The target needs `curl`, GNU `timeout` and util-linux `prlimit`. The request returns only an `operation` ID. It does not start installation before approval.
4. Check `rcarmo__hydra__provision__status({ operation })` in the same session. For `paired`, check the link and verify ordinary Work under the selected, managed or retained account. For `failed`, `unknown` or an unavailable operation after a restart, have the owner inspect the host and the link before any new request. An in-flight operation is never replayed after a disconnect or server restart.

Without a suitable native root transport, use machine settings for the owner handoff. Hydra does not handle SSH credentials or run sudo. A Pi owner with edit access creates the invitation. **Automatic installation** gives the owner a private command to run as root. For **Manual installation**, you can help verify and extract the matching archive. The owner copies the pairing record and pastes it in a private root terminal only at the installer’s `Enter pairing record:` prompt, which reads stdin with echo off. A blank **Linux execution account** uses `sh ./install.sh`, which defaults to `pi-hydra` or the retained binding. For an existing local account the owner uses `sh ./install.sh --user USER` with a matching archive that supports the flag.

See the same skill for running the owner-generated block through cloud-init, Proxmox QEMU or LXC, Portainer Docker exec, or ordinary SSH. Check the target and use only the handoff the owner approved. Keep the command and record out of chat and logs. The owner supplies a manual pairing record directly to the installer. Either form grants a single claim for ten minutes. An Inbox-approved installation cannot take over a pending private invitation.

The owner can revoke pairing without removing the machine or changing its workspace permissions, including when a damaged local pin shows the link as unavailable. If Pi says the pairing changed, ask the owner to check the machine again before confirming. Removing the machine also revokes pairing. Both leave the remote service and files in place.
