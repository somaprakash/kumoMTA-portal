#!/bin/bash
# KumoPortal (PHP) installer. Detects the OS and installs everything:
#   Ubuntu 22.04 / 24.04, Debian 12        -> apache2 + mod_php, ufw
#   Rocky Linux / AlmaLinux / RHEL 8 and 9  -> httpd + php-fpm, firewalld, SELinux labels
# Run as root from the folder that holds this file:
#   sudo bash install.sh                        install or upgrade
#   sudo bash install.sh --reset-admin-password
# Result: http(s)://<server>/kumoportal/  and  /live_logView/  (Apache on 80/443, no separate port)
#         + maintenance cron jobs (watchdog, 48 h log cleanup, daily safe restart)
set -euo pipefail
SRC="$(cd "$(dirname "$0")" && pwd)"
APP=/opt/kumoportal
DATA=/var/lib/kumoportal
[ "$(id -u)" -eq 0 ] || { echo "Run as root (sudo bash install.sh)"; exit 1; }

# ------------------------------------------------------------------ detect the OS
[ -r /etc/os-release ] || { echo "Cannot detect the OS (/etc/os-release missing)"; exit 1; }
. /etc/os-release
OS_ID="${ID:-}"; OS_LIKE="${ID_LIKE:-}"; OS_MAJOR="${VERSION_ID%%.*}"
case " $OS_ID $OS_LIKE " in
  *" debian "*|*" ubuntu "*) FAMILY=debian ;;
  *" rhel "*|*" centos "*|*" fedora "*|*" rocky "*|*" almalinux "*) FAMILY=rhel ;;
  *) echo "Unsupported OS: ${PRETTY_NAME:-$OS_ID}. Supported: Ubuntu/Debian, Rocky/AlmaLinux/RHEL 8-9."; exit 1 ;;
esac
if [ "$FAMILY" = rhel ] && [ "$OS_MAJOR" != 8 ] && [ "$OS_MAJOR" != 9 ]; then
  echo "Unsupported version: ${PRETTY_NAME:-$OS_ID}. Rocky/Alma/RHEL 8 or 9 are supported."; exit 1
fi
if [ "$FAMILY" = debian ]; then WEB=apache2; WEBUSER=www-data; else WEB=httpd; WEBUSER=apache; fi
echo "==> Detected: ${PRETTY_NAME:-$OS_ID}  ->  $WEB + PHP, web user '$WEBUSER'"

php_ok() { command -v php >/dev/null 2>&1 && [ "$(php -r 'echo PHP_VERSION_ID;' 2>/dev/null || echo 0)" -ge 80100 ]; }
as_web() { runuser -u "$WEBUSER" -- env KUMOPORTAL_DATA="$DATA" "$@"; }

# ------------------------------------------------------------------ packages
echo "==> Installing Apache + PHP"
if [ "$FAMILY" = debian ]; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq apache2 php libapache2-mod-php php-cli php-sqlite3 php-mbstring zstd acl cron curl openssh-client openssl >/dev/null
  a2enmod rewrite headers >/dev/null
  php_ok || { echo "ERROR: PHP 8.1 or newer is needed (found $(php -r 'echo PHP_VERSION;' 2>/dev/null)). Use Ubuntu 22.04+ / Debian 12+."; exit 1; }
else
  if ! php_ok; then
    # RHEL 8/9 ship an old PHP by default: switch the php module stream to 8.3 / 8.2 / 8.1 (first one available)
    dnf -y -q module reset php >/dev/null 2>&1 || true
    for v in 8.3 8.2 8.1; do
      if dnf -y -q module enable "php:$v" >/dev/null 2>&1; then echo "    PHP module stream php:$v"; break; fi
    done
  fi
  dnf -y -q install httpd php php-cli php-fpm php-pdo php-mbstring php-process zstd acl cronie curl \
      openssh-clients openssl policycoreutils-python-utils >/dev/null
  php_ok || dnf -y -q distro-sync 'php*' >/dev/null 2>&1 || true
  php_ok || { echo "ERROR: PHP 8.1 or newer is needed (found $(php -r 'echo PHP_VERSION;' 2>/dev/null)).";
              echo "       Enable Remi:  dnf install -y https://rpms.remirepo.net/enterprise/remi-release-$OS_MAJOR.rpm && dnf module reset -y php && dnf module enable -y php:remi-8.2   then run install.sh again"; exit 1; }
  systemctl enable --now php-fpm >/dev/null
fi
echo "    PHP $(php -r 'echo PHP_VERSION;')"

# ------------------------------------------------------------------ app files
echo "==> Copying the portal to $APP"
rm -rf "$APP.new" && mkdir -p "$APP.new"
cp -r "$SRC"/{public,src,remote,worker,bin,config.php,live_logView} "$APP.new"/
[ -f "$APP/config.php" ] && cp "$APP/config.php" "$APP.new/config.php"   # keep your settings on upgrade
[ -f "$APP/live_logView/config.php" ] && cp "$APP/live_logView/config.php" "$APP.new/live_logView/config.php"
rm -rf "$APP" && mv "$APP.new" "$APP"
chown -R root:root "$APP" && chmod -R go-w "$APP"

# ------------------------------------------------------------------ data folder
echo "==> Data folder $DATA (owned by $WEBUSER)"
if systemctl is-enabled kumoportal.service >/dev/null 2>&1; then
  echo "    old Python portal found - stopping it (your servers, users and passwords are kept)"
  systemctl disable --now kumoportal.service >/dev/null 2>&1 || true
fi
systemctl disable --now kumoportal-agent.service >/dev/null 2>&1 || true
install -d -m 0700 "$DATA"
chown -R "$WEBUSER:$WEBUSER" "$DATA"
install -d -o "$WEBUSER" -g "$WEBUSER" -m 0770 "$DATA/agent" "$DATA/agent/queue" "$DATA/agent/out"

if command -v selinuxenabled >/dev/null 2>&1 && selinuxenabled; then
  echo "==> SELinux: labelling the portal (read-only code, writable data)"
  semanage fcontext -a -t httpd_sys_content_t "$APP(/.*)?" 2>/dev/null || semanage fcontext -m -t httpd_sys_content_t "$APP(/.*)?"
  semanage fcontext -a -t httpd_sys_rw_content_t "$DATA(/.*)?" 2>/dev/null || semanage fcontext -m -t httpd_sys_rw_content_t "$DATA(/.*)?"
  restorecon -R "$APP" "$DATA"
  setsebool -P httpd_can_network_connect 1   # live_logView reads queues from KumoMTA's API on 127.0.0.1:8000
fi

as_web php "$APP/bin/kumoportal.php" init
if [ "${1:-}" = "--reset-admin-password" ]; then
  NEW=$(openssl rand -base64 12 | tr -d '/+=' | cut -c1-14)
  as_web php "$APP/bin/kumoportal.php" reset-admin "$NEW"
  echo "    new admin password: $NEW"
fi

# ------------------------------------------------------------------ live_logView: read access to KumoMTA logs
echo "==> live_logView: let $WEBUSER READ the KumoMTA logs and sources"
bash "$SRC/remote/log-access.sh" || true   # separate shell: an optional step must not stop the installer
if [ -d /var/log/kumomta ]; then
  if runuser -u "$WEBUSER" -- test -r /var/log/kumomta -a -x /var/log/kumomta; then echo "    OK - $WEBUSER can read /var/log/kumomta (also new log files)"
  else echo "    WARNING: $WEBUSER still cannot read /var/log/kumomta - check: ls -ld /var/log /var/log/kumomta; getfacl /var/log/kumomta"; fi
else
  echo "    KumoMTA is not installed yet - the portal's Install / Deploy gives this access automatically later"
fi

# ------------------------------------------------------------------ worker
echo "==> Root worker (runs the portal's jobs)"
cp "$SRC/worker/kumoportal-worker.service" /etc/systemd/system/
systemctl daemon-reload
systemctl enable kumoportal-worker.service >/dev/null
systemctl restart kumoportal-worker.service

# ------------------------------------------------------------------ Apache
echo "==> Apache site (/kumoportal and /live_logView)"
if [ "$FAMILY" = debian ]; then
  cp "$SRC/apache/kumoportal.conf" /etc/apache2/conf-available/kumoportal.conf
  a2enconf kumoportal >/dev/null
else
  cp "$SRC/apache/kumoportal.conf" /etc/httpd/conf.d/kumoportal.conf
  command -v selinuxenabled >/dev/null 2>&1 && selinuxenabled && restorecon /etc/httpd/conf.d/kumoportal.conf
fi
apachectl configtest
systemctl enable "$WEB" >/dev/null
systemctl reload "$WEB" 2>/dev/null || systemctl restart "$WEB"

# ------------------------------------------------------------------ firewall: 80/443
if command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then
  ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null; echo "==> ufw: 80/443 open"
elif systemctl is-active --quiet firewalld 2>/dev/null; then
  firewall-cmd -q --permanent --add-service=http; firewall-cmd -q --permanent --add-service=https; firewall-cmd -q --reload
  echo "==> firewalld: http/https open"
fi

# ------------------------------------------------------------------ maintenance cron jobs
echo "==> Cron jobs: watchdog (every 2 min), log cleanup > 48 h (hourly), safe restart (daily)"
install -m 0755 "$SRC/maintenance/kp-watchdog.sh"     /usr/local/sbin/kp-watchdog.sh
install -m 0755 "$SRC/maintenance/kp-logclean.sh"     /usr/local/sbin/kp-logclean.sh
install -m 0755 "$SRC/maintenance/kp-safe-restart.sh" /usr/local/sbin/kp-safe-restart.sh
install -m 0644 "$SRC/maintenance/kumoportal-maintenance.cron" /etc/cron.d/kumoportal-maintenance
if [ "$FAMILY" = debian ]; then systemctl enable --now cron >/dev/null 2>&1 || true; else systemctl enable --now crond >/dev/null 2>&1 || true; fi
echo "    log: /var/log/kp-maintenance.log   schedule: /etc/cron.d/kumoportal-maintenance   server time: $(date '+%F %T %Z')"

# ------------------------------------------------------------------ done
IP=$(ip -4 route get 1.1.1.1 2>/dev/null | grep -oP 'src \K[0-9.]+' || hostname -I | awk '{print $1}')
echo
echo "==> Done. Open:  http://$IP/kumoportal/"
echo "    Live log:    http://$IP/live_logView/   or   http://$IP/live_logView/mainIp=IP1,IP2"
[ -f "$DATA/initial_admin_password.txt" ] && echo "    First login: admin / $(cat "$DATA/initial_admin_password.txt")  (change it in Portal settings)"
echo "    Worker:      systemctl status kumoportal-worker"
echo "    Portal SSH public key (add to remote servers' /root/.ssh/authorized_keys):"
cat "$DATA/ssh/id_ed25519.pub" 2>/dev/null | sed 's/^/    /' || true
