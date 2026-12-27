# Use a Hydra machine

When a person wants to work on a paired Linux host, check the machine and workspace before running anything. Hydra supplies a remote environment to Pi Roam’s usual file and terminal tools.

## Check the target

Inspect `api("pi__things__workspace")` in Code Mode. Use `pi__things__workspace__things({ kind: "rcarmo__hydra__machine" })` to match the machine’s name, ID, home and permissions. You need Work on that machine. If it is hidden, disconnected or inaccessible, stop and ask the owner. Never substitute This device.

Check the selected machine and working folder in the tool you intend to use. Commands run as `pi-hydra` by default, or as the selected existing Linux account bound at installation. Confirm the host and scope before making changes. If Hydra reports too many targets or channels, let existing work finish before retrying.

## Inspect the link in this session

- `rcarmo__hydra__pane__open({})` opens the Hydra dashboard beside this conversation and returns `{ "opened": true }`.
- `rcarmo__hydra__pane__close({})` requests closure of matching dashboard tabs in this session and returns `{ "requested": true }`. It does not confirm that a viewer closed a tab.

The pane shows link status and Iroh history for machines the viewer can read. A person can refresh a card’s current window or open its native machine settings with edit access. Hydra paces repeat requests for the same pane action in the session. If a repeat request is refused, wait before retrying. The pane tools do not return chart data, grant access, navigate to settings, or start or stop a remote process.

## Leave pairing to the owner

Hydra has no agent pairing tool. Read `rcarmo.hydra:hydra-provision` in Pi Docs for prerequisites and recovery. A Pi owner with edit access creates the invitation in machine settings. **Automatic installation** gives the owner a private command to run as root with `curl`, GNU `timeout` and util-linux `prlimit` available. For **Manual installation**, you can help verify and extract the matching archive; the owner copies the record and pastes it in a private root terminal only at the installer’s `Enter pairing record:` prompt, which reads stdin with echo off. A blank **Linux execution account** uses `sh ./install.sh`, which defaults to `pi-hydra` or the retained binding. For an existing local account the owner uses `sh ./install.sh --user USER` with a matching archive that supports the flag.

Never ask for the command or pairing record, pass it to a tool, or put it in chat or logs. Either grants a single claim for ten minutes. A replacement invalidates the unused invitation.

The owner can revoke pairing without removing the machine or changing its workspace permissions, including when a damaged local pin shows the link as unavailable. If Pi says the pairing changed, ask the owner to check the machine again before confirming. Removing the machine also revokes pairing. Both leave the remote service and files in place.
