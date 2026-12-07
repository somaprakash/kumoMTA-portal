# What KumoPortal installs on the server

This page lists every cron job, scheduled timer, service, file and folder that KumoPortal creates or uses, so an admin always knows what is running on the box.

## Cron jobs and timers

| # | What | Where | Schedule | Created by |
|---|---|---|---|---|
| 1 | Delete old KumoMTA delivery logs | `/etc/cron.d/kumoportal-log-cleanup` | daily 03:17 | **Listeners & settings → Log cleanup → Apply on server** |
| 2 | Delete old policy backups (older than 30 days) | same file, same line | daily 03:17 | same |
| 3 | Renew the Let's Encrypt certificate | `certbot.timer` (systemd), installed by the certbot package | twice a day (certbot only renews when < 30 days left) | **SMTP Users → Get certificate** |
| 4 | Copy the renewed certificate to KumoMTA and restart it | `/etc/letsencrypt/renewal-hooks/deploy/kumomta.sh` | runs only after a successful renewal | same |

The portal never edits `root`'s personal crontab (`crontab -e`). Everything goes in `/etc/cron.d/` or systemd, so it is easy to find and remove.

### 1–2. Log cleanup: `/etc/cron.d/kumoportal-log-cleanup`

Contents with the default of **3 days**:

```cron
# Managed by KumoPortal: keep 3 day(s) of KumoMTA delivery logs. Runs daily at 03:17.
SHELL=/bin/bash
PATH=/usr/sbin:/usr/bin:/sbin:/bin
17 3 * * * root find /var/log/kumomta -type f -mtime +2 -delete >/dev/null 2>&1; find /opt/kumomta/etc/policy-backups -mindepth 1 -maxdepth 1 -mtime +30 -exec rm -rf {} + >/dev/null 2>&1
```

* `-mtime +2` deletes files older than 3 days. For *N* days the portal writes `+(N-1)`.
* Setting the days to `0` in the portal deletes this file. Logging itself keeps working.
* **Manual install without the portal:** save the block above as `/etc/cron.d/kumoportal-log-cleanup` with `chmod 644`.
* Check: `cat /etc/cron.d/kumoportal-log-cleanup` and `grep CRON /var/log/syslog | tail`.

### 3–4. Certificate renewal

```bash
systemctl list-timers certbot.timer           # when the next renewal check runs
certbot renew --dry-run                        # test renewal
cat /etc/letsencrypt/renewal-hooks/deploy/kumomta.sh
```

The hook copies `fullchain.pem` and `privkey.pem` into KumoMTA's TLS folder, makes them readable only by `kumod`, and restarts `kumomta`.

## Services

| Service | Purpose | Port(s) |
|---|---|---|
| `kumoportal` | the web panel (`/etc/systemd/system/kumoportal.service`) | 8090 (HTTPS) |
| `kumomta` | the MTA (installed from the official KumoMTA repo) | 25, 587, …, and 8000 (HTTP API, localhost only) |
| `kumo-tsa-daemon` | traffic shaping automation (optional) | 8008 (localhost) |

## Files and folders

| Path | What | Notes |
|---|---|---|
| `/opt/kumoportal/` | portal code | replaced on every install or update |
| `/var/lib/kumoportal/` | portal data: SQLite DB, `secret.key`, SSH key, TLS cert, first admin password | **back this up**. It is never in Git |
| `/etc/sudoers.d/kumoportal` | lets the portal run bash as root (only with `LOCAL_SUDO=1`) | remove it to revoke local control |
| `/opt/kumomta/etc/policy/` | generated `init.lua` + 5 TOML files | overwritten by every deploy |
| `/opt/kumomta/etc/policy-backups/` | the policy before each deploy | last 20 kept; the cron removes ones older than 30 days |
| `/opt/kumomta/etc/policy-staging/` | temporary validation folder | removed automatically |
| `/opt/kumomta/etc/policy-broken-<time>/` | a broken policy saved by *Force restart* | safe to delete after review |
| `/opt/kumomta/etc/dkim/<domain>/<selector>.key` | DKIM private keys | owner `kumod`, mode 600 |
| `/opt/kumomta/etc/tls/` | TLS certificate and key used by the SMTP listeners | |
| `/var/log/kumomta/` | delivery logs (zstd JSON, one file per segment) | cleaned by cron #1 |
| `/var/spool/kumomta/` | queued messages | **never delete while mail is queued** |
| `/run/kumoportal-deploy.lock` | deploy lock | released automatically |

## Backup in one command

```bash
tar -czf kumoportal-backup-$(date +%F).tar.gz /var/lib/kumoportal /opt/kumomta/etc/policy /opt/kumomta/etc/dkim /opt/kumomta/etc/tls
```
