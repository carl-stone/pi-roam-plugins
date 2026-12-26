# Use a Hydra machine

When a person wants to work on a paired Linux host, check the machine and workspace before running anything. Hydra supplies a remote environment to Pi Roam’s usual file and terminal tools.

## Check the target

Inspect `api("pi__things__workspace")` in Code Mode. Use `pi__things__workspace__things({ kind: "rcarmo__hydra__machine" })` to match the machine’s name, ID, home and permissions. You need Work on that machine. If it is hidden, disconnected or inaccessible, stop and ask the owner. Never substitute This device.

Check the selected machine and working folder in the tool you intend to use. Commands run as `pi-hydra`. Confirm the host and scope before making changes.

## Inspect the link in this session

- `rcarmo__hydra__pane__open({})` opens the Hydra dashboard beside this conversation and returns `{ "opened": true }`.
- `rcarmo__hydra__pane__close({})` requests closure of matching dashboard tabs in this session and returns `{ "requested": true }`. It does not confirm that a viewer closed a tab.

The pane shows link status and Iroh history for machines the viewer can read. A person can refresh a card’s current window or open its native machine settings with edit access. The pane tools do not return chart data, grant access, navigate to settings, or start or stop a remote process.

## Leave pairing to the owner

Hydra has no agent pairing tool. Read `rcarmo.hydra:hydra-provision` in Pi Docs for prerequisites and recovery. A Pi owner uses **Create installation command** in the machine’s settings and runs it privately as root on the intended host. Never request or post the command: it grants a single claim for ten minutes. A replacement invalidates the unused command.

The owner can revoke pairing without removing the machine or changing its workspace permissions. Removing the machine also revokes pairing. Both leave the remote service and files in place.
