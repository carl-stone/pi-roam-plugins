# Use a Hydra machine

When a person wants to work on a paired Linux host, check the machine and workspace before running anything. Hydra supplies a remote environment to Pi Roam’s usual file and terminal tools.

## Check the target

Inspect `api("pi__things__workspace")` in Code Mode. Use `pi__things__workspace__things({ kind: "rcarmo__hydra__machine" })` to match the machine’s name, ID, home and permissions. You need Work on that machine. If it is hidden, disconnected or inaccessible, stop and ask the owner. Never substitute This device.

Check the selected machine and working folder in the tool you intend to use. Commands run as `pi-hydra`. Confirm the host and scope before making changes.

## Leave pairing to the owner

Hydra has no agent pairing tool or session pane. A Pi owner uses **Create installation command** in the machine’s settings and runs it privately as root on the intended host. Never request or post the command: it grants a single claim for ten minutes. A replacement invalidates the unused command.

Removing the machine revokes pairing. It leaves the remote service and files in place.
