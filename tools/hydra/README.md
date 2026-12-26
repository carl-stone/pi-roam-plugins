# pi-roam-hydra

The parent accepts outbound Iroh connections from machines. Run one parent beside Pi Roam, as the same unprivileged user. Use a separate private state directory for each Pi. Only the parent needs an inbound UDP port. This preview uses direct IPv4, without external address discovery or a relay.

## Set up the parent once

Use the [GitHub release](https://github.com/rcarmo/pi-roam-plugins/releases) matching the plugin version. Tags follow `pi-roam-hydra-v0.1.0`. The release workflow builds both Linux archives on native runners. Each includes the link executable and that architecture’s unmodified `pi-env` from the repository lockfile. The two archives share one `SHA256SUMS` file. No archive contains an identity or an invitation.

Run the following on a Linux parent with curl, GNU coreutils and util-linux (`/usr/bin/flock`), replacing the example address with the parent’s reachable IPv4 address. If Pi runs in a container, publish the UDP port and persist the directory. Use a release and checksums you trust.

```sh
set -eu
umask 077
export PI_HYDRA_DIR="$HOME/.local/share/pi-roam-hydra"
mkdir -p "$PI_HYDRA_DIR"
cd "$PI_HYDRA_DIR"
base=https://github.com/rcarmo/pi-roam-plugins/releases/download/pi-roam-hydra-v0.1.0
address=192.0.2.10:42860
case $(uname -m) in x86_64) arch=x64;; aarch64) arch=arm64;; *) exit 1;; esac
archive=pi-roam-hydra-linux-$arch.tar.gz
curl -fsSLo SHA256SUMS "$base/SHA256SUMS"
curl -fsSLo "$archive" "$base/$archive"
grep -F "  $archive" SHA256SUMS | sha256sum -c -
tar xzf "$archive" pi-roam-hydra
printf '%s %s %s %s\n' "$address" "$base" "$(awk '/linux-x64/ {print $1}' SHA256SUMS)" "$(awk '/linux-arm64/ {print $1}' SHA256SUMS)" > distribution
./pi-roam-hydra parent "$PI_HYDRA_DIR" 0.0.0.0:42860
```

Keep the final command running under your service manager. Give the Pi Roam server the same `PI_HYDRA_DIR` in its service environment. If you cannot change the server environment, put the parent state under `hydra` in that Pi’s data directory instead. The directory must be private (mode 0700), local and support Linux file locks. Both processes must see the same directory inode. Follow [Pair a machine](../../plugins/hydra/README.md). If you mirror the release, use its base URL in `distribution` with the same filenames and checksums.

## Access and failure behaviour

- The command includes a parent public key, a slot derived from the Pi machine ID, and a ten-minute invitation. Do not log it or save it in shell history. Only the archive name goes to the download server. The remote generates its own key and pins the parent. The first valid claim pins the machine key. A restart uses that key, never a new invitation.
- Treat the state directory and the local Pi service account as trusted. The Unix socket is not a security boundary between programs running as this account. Keep agents that are not trusted on separate hosts. The plugin checks Work for each worker connection and closes its channels when it loses access.
- Each stream starts a separate `pi-env serve` via a private systemd socket. A lost stream fails outstanding work. Reconnecting does not repeat it. Check `journalctl -u pi-hydra` for connection problems. A different parent or slot requires an intentional reinstall, not a second pairing command.

## Test a native package

From the repository root with Node, Bun and stable Rust installed:

```sh
bun install --ignore-scripts --frozen-lockfile
cargo build --locked --manifest-path tools/hydra/Cargo.toml
arch=$(node -p process.arch)
tools/hydra/pack.sh /tmp/packages "$arch" tools/hydra/target/debug/pi-roam-hydra
node tools/hydra/smoke.mjs "/tmp/packages/pi-roam-hydra-linux-$arch.tar.gz"
```

The fixture uses loopback, disposable keys and a Unix socket in place of systemd. It tests expiry, wrong tickets, replay and restart, then runs Pi Roam’s connector contract against the packaged daemon and reattaches a kept terminal on a fresh connection. It never uses the production Pi.
