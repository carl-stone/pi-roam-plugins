---
name: hydra-provision
description: Provision, verify, upgrade or recover a Pi Roam Hydra Linux machine over Iroh. Use for owner-approved pairing, relay and rendezvous choices, systemd failures or safe removal.
---

# Provision a Hydra machine

Use this skill to pair, verify or recover a Linux machine without exposing its invitation. Identify the target Pi, workspace, Linux host and intended project folder. Confirm who owns the Pi and which operations the person authorised. Do not start a second parent, change network policy, publish a release or grant Work just to test a connection.

## Check the two ends

1. On the Pi, check that `rcarmo.hydra` is enabled and that its matching parent is running as the same unprivileged user. The private directory is `PI_HYDRA_DIR` or `hydra` under that Pi’s data directory. It must be local, mode 0700, and shared with the parent. Check for the `connect` socket without dumping the directory or its contents.
2. If the parent is missing, follow `tools/hydra/README.md` in the matching tagged source. Verify both archives against `SHA256SUMS` from the official release before configuring the parent. Stop if no verified release is available. Do not substitute a development build. Choose either external supervision or the local `supervise.sha256` opt-in file for Pi supervision, never both. The latter requires a verified executable and an ephemeral bind address.
3. On the authorised remote host, run the following read-only checks. Expect Linux `x86_64`, `aarch64` or `arm64`, systemd 250 or later and standard GNU utilities. Installation needs a private root shell. An existing `pi-hydra` or `pi-hydra-link` account is not proof of a managed installation. Never take over an unrelated or legacy account.

```sh
uname -sm
systemctl show --property=Version --value
command -v curl || command -v wget
command -v tar sha256sum flock runuser getent systemctl awk groupadd useradd
```

## Choose the connection

Use Iroh public relays unless the owner specifies a private HTTPS relay. Do not request a published UDP port, SSH login, VPN or Radius account. Allow outbound HTTPS and DNS. Outbound UDP lets Iroh try a direct path. A relay path is a valid connection.

Relay choice and rendezvous are independent. `auto` selects public relays and signed discovery; `public` skips discovery. A private HTTPS origin alone skips discovery; `auto+` before that origin enables it. Explain that publication advertises the parent endpoint ID and relay location, including a private relay’s name, to n0. Never enable publication on someone else’s behalf without approval. Turning off a machine’s lookup does not stop publication by its parent. A custom client relay does not change the parent relay. Refuse credentials, paths, query strings and fragments in origins.

## Let the owner enrol the machine

For an unpaired Hydra machine with a trusted native root transport already configured, use `rcarmo__hydra__provision__request({ machine, transport })`. Pass the two Thing IDs, not an address or shell command. Both machines need to be available to the session. Ask the Pi owner to verify the two names in **Inbox** and approve. Automated installation uses the parent's route with rendezvous lookup off and requires an HTTPS release URL. Use `rcarmo__hydra__provision__status({ operation })` in the same session, then check **Link status**. On a failed or unknown result, inspect the target before asking for another review. The invitation never appears in the tool result.

If there is no suitable transport, pair manually:

Ask the Pi owner to create a named **Hydra machine** in the agreed workspace, keep the default relay unless a custom relay is required, then choose **Create installation command** and **Copy installation command**. Leave **Rendezvous discovery** off unless the parent uses `auto` or `auto+` and the owner approves lookup. Set this before creating the command. Have the owner run that command directly in a private root shell on the remote host with history and tracing disabled. It detects the architecture, checks the archive, installs the services and pairs automatically.

Never ask for the command, ticket or keys in chat. Do not retrieve, reconstruct, print or save them, including in tool arguments, screenshots, environment captures or logs. An unused command expires after ten minutes. Issuing another replaces the previous invitation. A successful pairing pins the machine identity.

## Verify and recover

- Ask the owner to open **Hydra** in the session menu. If available, `rcarmo__hydra__pane__open({})` opens it without starting a shell. Confirm the intended machine is connected. Graphs show Iroh transport measurements, not command success.
- If authorised on the remote host, run `systemctl is-active pi-hydra.service pi-hydra-env.socket`. In a Pi Roam session explicitly placed on that machine with Work access, run `id -un` and `pwd`. Expect `pi-hydra` and the agreed folder. Never use root for project work. Report the machine name, path type, checks and any remaining permission issue, not credentials or raw logs.
- For a failed first connection, check the system clock, outbound access, relay TLS and the parent service. Check the service journal locally and report only a redacted diagnosis. Retry a fresh invitation only for the same unpaired machine and parent. A fresh command can change its route without replacing the host key. If the units start but the new route fails, use another fresh command to return to the former route; binary rollback does not change it. Never delete or replace a key to fix an identity mismatch. After a disconnect, inspect the outcome before repeating any command.
- With explicit maintenance approval, use a verified extracted bundle on the remote host. Run `sh install.sh upgrade`, `sh install.sh rollback` or `sh install.sh uninstall` as appropriate. Drain work and kept terminals first. Uninstall retains accounts, identity and files. In machine settings, **Revoke pairing** disconnects the machine and removes its link history but keeps its permissions. Deleting the machine also revokes access. Confirm the intended action and its scope before either operation.
