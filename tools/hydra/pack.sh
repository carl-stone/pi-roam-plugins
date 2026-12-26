#!/bin/sh
# pack.sh OUTPUT_DIR x64|arm64 BINARY
set -eu
case $2 in x64|arm64) ;; *) exit 2;; esac
mkdir -p "$1"
out=$(realpath "$1")
src=$(realpath "$(dirname "$0")")
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cp "$3" "$tmp/pi-roam-hydra"
cp "$src/../../node_modules/@earendil-works/pi-env/bin/pi-env-linux-$2/pi-env" "$tmp/pi-env"
cp "$src/../../LICENSE" "$tmp/LICENSE"
tar czf "$out/pi-roam-hydra-linux-$2.tar.gz" -C "$tmp" pi-env pi-roam-hydra LICENSE \
    -C "$src" LICENSE.pi-env install.sh run-env pi-hydra.service pi-hydra-env.socket pi-hydra-env@.service
