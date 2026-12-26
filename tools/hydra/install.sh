#!/bin/sh
# Run from the verified bundle. The invitation arrives only on stdin.
set -eu
[ "$(id -u)" = 0 ] || { echo 'Run as root.' >&2; exit 1; }
[ -d /run/systemd/system ] || { echo 'Hydra requires systemd.' >&2; exit 1; }
[ "$(systemctl --version | awk 'NR==1 {print $2}')" -ge 250 ] || { echo 'Hydra requires systemd 250 or later.' >&2; exit 1; }
./pi-roam-hydra --version
read -r parent address slot ticket
state=/var/lib/pi-hydra-link
bin=/usr/local/lib/pi-hydra
units=/etc/systemd/system
if [ ! -e "$state/parent" ]; then
    for u in pi-hydra-link pi-hydra; do
        if getent passwd "$u" >/dev/null || getent group "$u" >/dev/null; then
            echo "Reserved account already exists: $u" >&2; exit 1
        fi
    done
    [ ! -e "$state" ] && [ ! -e /var/lib/pi-hydra ] || exit 1
    useradd -r -U -d "$state" -s /usr/sbin/nologin pi-hydra-link
    useradd -r -U -d /var/lib/pi-hydra -s /usr/sbin/nologin pi-hydra
    install -d -m700 -o pi-hydra -g pi-hydra /var/lib/pi-hydra
    install -d -m700 "$state"
    printf '%s %s %s\n' "$parent" "$address" "$slot" > "$state/parent"
    chown -R pi-hydra-link:pi-hydra-link "$state"
fi
# Never let a rerun repoint a machine or follow links in a service user's home as root.
[ "$(runuser -u pi-hydra-link -- cat "$state/parent")" = "$parent $address $slot" ] || { echo 'Already configured for another machine.' >&2; exit 1; }
install -d -m755 "$bin"
install -m755 pi-env pi-roam-hydra run-env "$bin/"
install -m644 pi-hydra.service pi-hydra-env.socket pi-hydra-env@.service "$units/"
systemctl daemon-reload
systemctl enable --now pi-hydra-env.socket
systemctl stop pi-hydra.service
printf '%s' "$ticket" | runuser -u pi-hydra-link -- sh -c 'umask 077; cat > /var/lib/pi-hydra-link/invite'
systemctl enable --now pi-hydra.service
for i in $(seq 1 45); do
    if [ ! -e "$state/invite" ] && systemctl is-active --quiet pi-hydra.service; then
        echo 'Hydra connected to the parent.'; exit 0
    fi
    sleep 1
done
echo 'Hydra installed but not connected. Check the invitation and UDP route. The service will retry.' >&2
exit 1
