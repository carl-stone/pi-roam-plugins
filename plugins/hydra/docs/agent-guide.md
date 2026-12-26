# Use a Hydra machine

When a person wants to work on a paired Linux host, check the machine and workspace before running anything. Hydra supplies a remote environment to Pi Roam’s usual file and terminal tools.

## Check the target

Inspect `api("pi__things__workspace")` in Code Mode. Use `pi__things__workspace__things({ kind: "rcarmo__hydra__machine" })` to match the machine’s name, ID, home and permissions. You need Work on that machine. If it is hidden, disconnected or inaccessible, stop and ask the owner. Never substitute This device.

Check the selected machine and working folder in the tool you intend to use. Commands run as `pi-hydra`. Confirm the host and scope before making changes.

## Inspect the link in this session

- `rcarmo__hydra__pane__open({})` opens the Hydra dashboard beside this conversation and returns `{ "opened": true }`.
- `rcarmo__hydra__pane__close({})` requests closure of matching dashboard tabs in this session and returns `{ "requested": true }`. It does not confirm that a viewer closed a tab.

The pane shows link status and Iroh history for machines the viewer can read. The tools do not return chart data, grant access, or start or stop a remote process.

## Request owner-approved provisioning

1. Read `rcarmo.hydra:hydra-provision` in Pi Docs. Find the unpaired Hydra machine and the existing remote machine for installation. Confirm these are the two machines the person wants. The session needs **Work** on both. The owner needs **Pair** on the Hydra machine and **Use** on the transport in this session. Do not grant either permission yourself.
2. Call `rcarmo__hydra__provision__request({ machine, transport })` with their Thing IDs. The transport must already be a trusted native root connection to a remote Linux systemd host with pi-env process support. An SSH Machine can provide this. Do not use This device, a Proxmox cluster or Portainer endpoint ID. Do not change the root account, install a guest agent, or escalate privileges.
3. Ask the Pi owner to check the two named machines and approve once in **Inbox**. The server verifies the release and sends the invitation on the installer’s stdin. The request returns only an `operation` ID; it does not install before approval.
4. Check `rcarmo__hydra__provision__status({ operation })` in the same session. For `paired`, check the link and verify ordinary Work as `pi-hydra`. For `failed` or `unknown`, have the owner inspect the approved host and Hydra link before any new request. An in-flight operation is never replayed after a disconnect or server restart.

If no suitable transport is available, a Pi owner can still use **Create installation command** in the machine’s settings and run it privately as root on the intended host. Never request or post that command. It authorises a single claim for ten minutes.

The owner can revoke pairing without removing the machine or changing its workspace permissions. Removing the machine also revokes pairing. Both leave the remote service and files in place.
