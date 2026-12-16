#!/bin/bash
# KumoPortal - installed by install.sh as /usr/local/sbin/kp-watchdog.sh (cron: every 2 minutes)
# Every 2 minutes: start anything that is down, restart Apache if it stops answering.
LOG=/var/log/kp-maintenance.log
note(){ echo "$(date '+%F %T') watchdog: $*" >> "$LOG"; }
# Ubuntu/Debian: apache2 + ufw   |   Rocky/Alma 8-9: httpd + firewalld
WEB=apache2; systemctl cat apache2.service >/dev/null 2>&1 || WEB=httpd
# a portal deploy or the safe restart is running -> do not touch services now
flock -n /run/kumoportal-deploy.lock true 2>/dev/null || exit 0
flock -n /run/kp-safe-restart.lock true 2>/dev/null || exit 0

for s in $WEB php-fpm kumomta kumo-tsa-daemon kumoportal-worker; do
  systemctl cat "$s.service" >/dev/null 2>&1 || continue          # not installed here
  systemctl is-enabled --quiet "$s" 2>/dev/null || continue        # switched off on purpose
  if ! systemctl is-active --quiet "$s"; then
    systemctl reset-failed "$s" 2>/dev/null
    if systemctl start "$s"; then note "$s was down - started"; else note "$s was down - start FAILED (journalctl -u $s)"; fi
  fi
done

# Apache running but hung (no answer / 5xx) -> restart it
code=$(curl -s -o /dev/null -m 15 -w '%{http_code}' http://127.0.0.1/kumoportal/)
if [ "$code" = "000" ] || [ "${code:0:1}" = "5" ]; then
  systemctl restart $WEB && note "$WEB not answering (HTTP $code) - restarted"
fi

# firewall on but 80/443 missing -> HTTP is blocked from outside, open them again
if command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then
  ufw status | grep -qE '^(80|80,443)(/tcp)?[[:space:]]+ALLOW' || { ufw allow 80/tcp >/dev/null; note "ufw: 80/tcp was not open - opened"; }
  ufw status | grep -qE '^(443|80,443)(/tcp)?[[:space:]]+ALLOW' || { ufw allow 443/tcp >/dev/null; note "ufw: 443/tcp was not open - opened"; }
elif systemctl is-active --quiet firewalld 2>/dev/null; then
  open=" $(firewall-cmd --list-services) $(firewall-cmd --list-ports) "
  [[ "$open" == *" http "* || "$open" == *" 80/tcp "* ]]  || { firewall-cmd -q --permanent --add-service=http;  CH=1; note "firewalld: http was not open - opened"; }
  [[ "$open" == *" https "* || "$open" == *" 443/tcp "* ]] || { firewall-cmd -q --permanent --add-service=https; CH=1; note "firewalld: https was not open - opened"; }
  [ -n "${CH:-}" ] && firewall-cmd -q --reload
fi
exit 0
