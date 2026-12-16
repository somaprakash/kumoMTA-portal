#!/bin/bash
# KumoPortal - installed by install.sh as /usr/local/sbin/kp-safe-restart.sh (cron: once a day)
# Once a day: restart KumoMTA ONLY if its config is valid (queued mail stays in the spool),
# reload Apache gracefully (open pages are not cut), restart the portal worker.
LOG=/var/log/kp-maintenance.log
note(){ echo "$(date '+%F %T') safe-restart: $*" >> "$LOG"; }
# Ubuntu/Debian: apache2 + ufw   |   Rocky/Alma 8-9: httpd + firewalld
WEB=apache2; systemctl cat apache2.service >/dev/null 2>&1 || WEB=httpd
exec 9>/run/kp-safe-restart.lock; flock -n 9 || exit 0
exec 8>/run/kumoportal-deploy.lock; flock -w 600 8 || { note "a deploy is running - skipped today"; exit 0; }
K=/opt/kumomta/sbin/kumod
if [ -x "$K" ]; then
  if timeout 60 "$K" --policy /opt/kumomta/etc/policy/init.lua --user kumod --validate >/dev/null 2>&1; then
    systemctl restart kumomta; sleep 8
    if systemctl is-active --quiet kumomta; then note "kumomta restarted OK"
    else systemctl reset-failed kumomta; systemctl start kumomta; note "kumomta did not come up - started again (check journalctl -u kumomta)"; fi
    systemctl is-enabled --quiet kumo-tsa-daemon 2>/dev/null && systemctl restart kumo-tsa-daemon
  else
    note "kumomta config is INVALID - NOT restarted (fix it in the portal, then Deploy)"
  fi
fi
systemctl cat php-fpm.service >/dev/null 2>&1 && systemctl is-active --quiet php-fpm && systemctl reload php-fpm && note "php-fpm reloaded"
if apachectl configtest >/dev/null 2>&1; then systemctl reload $WEB || systemctl restart $WEB; note "$WEB reloaded"
else note "$WEB config test FAILED - not reloaded (apachectl configtest)"; fi
systemctl cat kumoportal-worker.service >/dev/null 2>&1 && systemctl restart kumoportal-worker && note "kumoportal-worker restarted"
exit 0
