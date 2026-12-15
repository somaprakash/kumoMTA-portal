#!/bin/bash
# KumoPortal (PHP) installer - Ubuntu / Debian. Run as root from the folder that holds this file:
#   sudo bash install.sh                    install or upgrade
#   sudo bash install.sh --reset-admin-password
# Result: http(s)://<server>/kumoportal/  (Apache on 80/443, no separate port)
set -euo pipefail
SRC="$(cd "$(dirname "$0")" && pwd)"
APP=/opt/kumoportal
DATA=/var/lib/kumoportal
[ "$(id -u)" -eq 0 ] || { echo "Run as root (sudo bash install.sh)"; exit 1; }

echo "==> Installing Apache + PHP"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq apache2 php libapache2-mod-php php-cli php-sqlite3 php-mbstring zstd acl openssh-client openssl >/dev/null
a2enmod rewrite headers >/dev/null

echo "==> Copying the portal to $APP"
rm -rf "$APP.new" && mkdir -p "$APP.new"
cp -r "$SRC"/{public,src,remote,worker,bin,config.php,live_logView} "$APP.new"/
[ -f "$APP/config.php" ] && cp "$APP/config.php" "$APP.new/config.php"   # keep your settings on upgrade
[ -f "$APP/live_logView/config.php" ] && cp "$APP/live_logView/config.php" "$APP.new/live_logView/config.php"
rm -rf "$APP" && mv "$APP.new" "$APP"
chown -R root:root "$APP" && chmod -R go-w "$APP"

echo "==> Data folder $DATA (owned by www-data)"
if systemctl list-unit-files kumoportal.service >/dev/null 2>&1 && systemctl is-enabled kumoportal.service >/dev/null 2>&1; then
  echo "    old Python portal found - stopping it (your servers, users and passwords are kept)"
  systemctl disable --now kumoportal.service >/dev/null 2>&1 || true
fi
systemctl disable --now kumoportal-agent.service >/dev/null 2>&1 || true
install -d -m 0700 "$DATA"
chown -R www-data:www-data "$DATA"
install -d -o www-data -g www-data -m 0770 "$DATA/agent" "$DATA/agent/queue" "$DATA/agent/out"
sudo -u www-data KUMOPORTAL_DATA="$DATA" php "$APP/bin/kumoportal.php" init

if [ "${1:-}" = "--reset-admin-password" ]; then
  NEW=$(openssl rand -base64 12 | tr -d '/+=' | cut -c1-14)
  sudo -u www-data KUMOPORTAL_DATA="$DATA" php "$APP/bin/kumoportal.php" reset-admin "$NEW"
  echo "    new admin password: $NEW"
fi

echo "==> live_logView: let Apache (www-data) READ the KumoMTA logs and sources"
if [ ! -d /var/log/kumomta ] && id kumod >/dev/null 2>&1; then
  mkdir -p /var/log/kumomta && chown kumod:kumod /var/log/kumomta
fi
if [ -d /var/log/kumomta ]; then
  setfacl -R -m u:www-data:rX /var/log/kumomta && setfacl -d -m u:www-data:rX /var/log/kumomta
  for d in /opt/kumomta /opt/kumomta/etc /opt/kumomta/etc/policy; do [ -d "$d" ] && setfacl -m u:www-data:rX "$d"; done
  [ -f /opt/kumomta/etc/policy/sources.toml ] && setfacl -m u:www-data:r /opt/kumomta/etc/policy/sources.toml
  if sudo -u www-data test -r /var/log/kumomta -a -x /var/log/kumomta; then echo "    OK - www-data can read /var/log/kumomta (also new log files)"
  else echo "    WARNING: www-data still cannot read /var/log/kumomta - check: ls -ld /var/log /var/log/kumomta; getfacl /var/log/kumomta"; fi
else
  echo "    KumoMTA is not installed yet - the portal's Install / Deploy gives this access automatically later"
fi
echo "==> Root worker (runs the portal's jobs)"
cp "$SRC/worker/kumoportal-worker.service" /etc/systemd/system/
systemctl daemon-reload
systemctl enable kumoportal-worker.service >/dev/null
systemctl restart kumoportal-worker.service

echo "==> Apache site"
cp "$SRC/apache/kumoportal.conf" /etc/apache2/conf-available/kumoportal.conf
a2enconf kumoportal >/dev/null
apache2ctl configtest
systemctl enable apache2 >/dev/null
systemctl reload apache2 2>/dev/null || systemctl restart apache2
command -v ufw >/dev/null && ufw status | grep -q active && { ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null; }

IP=$(ip -4 route get 1.1.1.1 2>/dev/null | grep -oP 'src \K[0-9.]+' || hostname -I | awk '{print $1}')
echo
echo "==> Done. Open:  http://$IP/kumoportal/"
echo "    Live log:    http://$IP/live_logView/   or   http://$IP/live_logView/mainIp=IP1,IP2"
[ -f "$DATA/initial_admin_password.txt" ] && echo "    First login: admin / $(cat "$DATA/initial_admin_password.txt")  (change it in Portal settings)"
echo "    Worker:      systemctl status kumoportal-worker"
echo "    Portal SSH public key (add to remote servers' /root/.ssh/authorized_keys):"
cat "$DATA/ssh/id_ed25519.pub" 2>/dev/null | sed 's/^/    /' || true
