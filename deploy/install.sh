#!/usr/bin/env bash
# Install KumoPortal as a systemd service.
#   sudo ./deploy/install.sh            # portal manages remote servers over SSH
#   sudo LOCAL_SUDO=1 ./deploy/install.sh   # also manage KumoMTA on THIS machine ("local" mode + "use sudo")
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "Run as root (sudo)."; exit 1; }
SRC="$(cd "$(dirname "$0")/.." && pwd)"

command -v python3 >/dev/null || { echo "python3 is required"; exit 1; }
python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)' || { echo "Python 3.8+ required"; exit 1; }
for bin in ssh ssh-keygen openssl; do
  command -v "$bin" >/dev/null || echo "WARNING: '$bin' not found - install openssh-client / openssl"
done

id kumoportal >/dev/null 2>&1 || useradd --system --home-dir /var/lib/kumoportal --shell /usr/sbin/nologin kumoportal
install -d -o kumoportal -g kumoportal -m 0700 /var/lib/kumoportal
rm -rf /opt/kumoportal && mkdir -p /opt/kumoportal
cp -r "$SRC/kumoportal" /opt/kumoportal/
chown -R root:root /opt/kumoportal

if [ "${LOCAL_SUDO:-0}" = "1" ]; then
  echo "kumoportal ALL=(root) NOPASSWD: /bin/bash, /usr/bin/bash" > /etc/sudoers.d/kumoportal
  chmod 440 /etc/sudoers.d/kumoportal
  visudo -cf /etc/sudoers.d/kumoportal
  echo "==> Granted kumoportal passwordless sudo for local management (choose 'This machine' + 'Use sudo')."
fi

install -m 0644 "$SRC/deploy/kumoportal.service" /etc/systemd/system/kumoportal.service
systemctl daemon-reload
systemctl enable kumoportal
# Always restart so an already-running old version is replaced by the new code
systemctl restart kumoportal
sleep 2
if ! systemctl is-active --quiet kumoportal; then
  echo "ERROR: kumoportal failed to start:"; journalctl -u kumoportal -n 30 --no-pager; exit 1
fi
echo "==> Running version: $(grep -m1 '^VERSION' /opt/kumoportal/kumoportal/app.py | cut -d'"' -f2)"
echo
echo "==> KumoPortal is running: https://$(hostname -I | awk '{print $1}'):8090  (self-signed certificate)"
if [ -f /var/lib/kumoportal/initial_admin_password.txt ]; then
  echo "==> First-install login: admin / $(cat /var/lib/kumoportal/initial_admin_password.txt)  (if you changed it, use your own password)"
fi
echo "==> Portal SSH public key (add to authorized_keys on each KumoMTA server):"
cat /var/lib/kumoportal/ssh/id_ed25519.pub 2>/dev/null || echo "   (see Portal settings in the UI)"
