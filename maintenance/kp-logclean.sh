#!/bin/bash
# KumoPortal - installed by install.sh as /usr/local/sbin/kp-logclean.sh (cron: every hour)
# Every hour: delete logs older than 48 hours (files not written for 48 h; the live log file is never touched).
LOG=/var/log/kp-maintenance.log
before=$(du -sm /var/log/kumomta 2>/dev/null | cut -f1)
find /var/log/kumomta -type f -mmin +2880 -delete 2>/dev/null                    # KumoMTA delivery logs
find /var/log/apache2 /var/log/httpd -type f \( -name '*.gz' -o -name '*-[0-9]*' -o -name '*.[0-9]' \) -mmin +2880 -delete 2>/dev/null   # old rotated Apache logs
find /var/log -maxdepth 2 -type f \( -name '*.[0-9].gz' -o -name '*-20[0-9][0-9][01][0-9][0-3][0-9]' \) -mmin +2880 -delete 2>/dev/null   # rotated system logs (Ubuntu .gz / Rocky -YYYYMMDD)
journalctl --vacuum-time=2d >/dev/null 2>&1                                       # systemd journal
find /tmp -maxdepth 1 -name 'kumo*-*.json*' -mmin +60 -delete 2>/dev/null         # live log caches
[ -f "$LOG" ] && [ "$(stat -c %s "$LOG")" -gt 5000000 ] && tail -n 2000 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"
after=$(du -sm /var/log/kumomta 2>/dev/null | cut -f1)
[ "${before:-0}" != "${after:-0}" ] && echo "$(date '+%F %T') logclean: /var/log/kumomta ${before}MB -> ${after}MB" >> "$LOG"
exit 0
